import json
import io
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import benchmark_reports as benchmark


class BenchmarkTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.db_path = self.root / "analysis.sqlite"
        self.output = self.root / "benchmark.json"
        with patch.object(benchmark.legacy, "DB_PATH", self.db_path):
            db = benchmark.legacy.open_db()
            if not any(row["name"] == "pipeline_version" for row in db.execute("PRAGMA table_info(report_runs)")):
                db.execute("ALTER TABLE report_runs ADD COLUMN pipeline_version INTEGER NOT NULL DEFAULT 1")
            db.execute("INSERT INTO companies VALUES('company','US','1','Example','')")
            db.execute(
                "INSERT INTO company_filings(id,company_id,source_key,market,url,title,form_type,filed_at,report_date) VALUES('primary','company','US:primary','US','https://www.sec.gov/primary','Current','10-K','2026-03-01','2025-12-31')"
            )
            db.commit()
            db.close()

    def run_benchmark(self, *, prior=None, exit_code=0, start_error=None, timed_out=False):
        argv = [
            "benchmark_reports.py",
            "--primary",
            "primary",
            "--disposable",
            "--output",
            str(self.output),
        ]
        if prior:
            argv.extend(["--prior", prior])

        class Process:
            pid = 1

            def wait(self, timeout):
                if timeout == 3600 and timed_out:
                    raise benchmark.subprocess.TimeoutExpired("report worker", timeout)
                return exit_code

        def start_worker(*_args, **_kwargs):
            if start_error:
                raise start_error
            db = benchmark.legacy.open_db()
            run = db.execute("SELECT * FROM report_runs").fetchone()
            db.execute(
                "UPDATE report_runs SET status=?,payload=? WHERE id=?",
                (
                    "running" if exit_code else "partial",
                    json.dumps({
                        "version": 2,
                        "preprocessing": {"status": "ready"},
                        "coverage": {"reviewed": 1, "total": 1},
                        "summary": [{
                            "evidence": [{
                                "filingId": "primary",
                                "anchor": "page-1",
                                "quote": "Validated evidence",
                            }]
                        }],
                    }),
                    run["id"],
                ),
            )
            db.commit()
            db.close()
            return Process()

        with (
            patch.object(sys, "argv", argv),
            patch.object(benchmark.subprocess, "Popen", side_effect=start_worker),
            patch.object(benchmark.scheduler.os, "killpg"),
            patch.object(benchmark.legacy, "DB_PATH", self.db_path),
            redirect_stdout(io.StringIO()),
        ):
            return benchmark.main()

    def test_single_primary_benchmark_stores_no_comparison(self):
        self.assertEqual(self.run_benchmark(), 0)
        db = sqlite3.connect(self.db_path)
        run = db.execute(
            "SELECT prior_id,filing_ids FROM report_runs"
        ).fetchone()
        db.close()
        self.assertEqual(run, (None, '["primary"]'))
        self.assertEqual(json.loads(self.output.read_text())["status"], "partial")

    def test_pair_benchmark_keeps_both_filings(self):
        db = sqlite3.connect(self.db_path)
        db.execute(
            "INSERT INTO company_filings(id,company_id,source_key,market,url,title,form_type,filed_at,report_date) VALUES('prior','company','US:prior','US','https://www.sec.gov/prior','Prior','10-K','2025-03-01','2024-12-31')"
        )
        db.commit()
        db.close()
        self.assertEqual(self.run_benchmark(prior="prior"), 0)
        db = sqlite3.connect(self.db_path)
        run = db.execute(
            "SELECT prior_id,filing_ids FROM report_runs"
        ).fetchone()
        db.close()
        self.assertEqual(run[0], "prior")
        self.assertEqual(json.loads(run[1]), ["primary", "prior"])

    def test_pair_benchmark_rejects_later_filed_prior(self):
        db = sqlite3.connect(self.db_path)
        db.execute(
            "INSERT INTO company_filings(id,company_id,source_key,market,url,title,form_type,filed_at,report_date) VALUES('prior','company','US:prior','US','https://www.sec.gov/prior','Prior amendment','10-K','2026-04-01','2024-12-31')"
        )
        db.commit()
        db.close()
        with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            self.run_benchmark(prior="prior")
        self.assertFalse(self.output.exists())

    def test_benchmark_cannot_run_static_demo_filings(self):
        db = sqlite3.connect(self.db_path)
        db.execute("UPDATE company_filings SET source_key='US:local-fictional:example'")
        db.commit()
        db.close()
        with redirect_stderr(io.StringIO()) as error, self.assertRaises(SystemExit):
            self.run_benchmark()
        self.assertIn("Fictional demo reports are static", error.getvalue())
        self.assertFalse(self.output.exists())

    def test_failed_worker_preserves_partial_checkpoint(self):
        self.assertEqual(self.run_benchmark(exit_code=1), 1)
        db = sqlite3.connect(self.db_path)
        run = db.execute("SELECT status,error,payload FROM report_runs").fetchone()
        db.close()
        self.assertEqual(run[0], "partial")
        self.assertIn("process failed", run[1])
        self.assertEqual(json.loads(run[2])["coverage"]["reviewed"], 1)

    def test_timeout_preserves_only_a_post_gate_checkpoint(self):
        self.assertEqual(self.run_benchmark(timed_out=True), 1)
        db = sqlite3.connect(self.db_path)
        run = db.execute("SELECT status,error,payload FROM report_runs").fetchone()
        db.close()
        self.assertEqual(run[0], "partial")
        self.assertIn("deadline", run[1])
        self.assertEqual(json.loads(run[2])["preprocessing"]["status"], "ready")

    def test_benchmark_tags_run_with_v2_pipeline(self):
        self.assertEqual(self.run_benchmark(), 0)
        db = sqlite3.connect(self.db_path)
        self.assertEqual(
            db.execute("SELECT pipeline_version FROM report_runs").fetchone()[0], 2
        )
        db.close()

    def test_benchmark_cannot_overwrite_its_database(self):
        self.output = self.db_path
        with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            self.run_benchmark()
        db = sqlite3.connect(self.db_path)
        self.addCleanup(db.close)
        self.assertEqual(db.execute("SELECT count(*) FROM report_runs").fetchone(), (0,))

    def test_worker_launch_failure_does_not_leave_queued_run(self):
        self.assertEqual(self.run_benchmark(start_error=OSError("exec failed")), 1)
        result = json.loads(self.output.read_text())
        self.assertEqual(result["status"], "unavailable")
        self.assertIn("exec failed", result["error"])

    def test_benchmark_requires_disposable_acknowledgment(self):
        argv = [
            "benchmark_reports.py",
            "--primary",
            "primary",
            "--output",
            str(self.output),
        ]
        with (
            patch.object(sys, "argv", argv),
            patch.object(benchmark.legacy, "DB_PATH", self.db_path),
            redirect_stderr(io.StringIO()),
            self.assertRaises(SystemExit),
        ):
            benchmark.main()
        self.assertFalse(self.output.exists())


if __name__ == "__main__":
    unittest.main()
