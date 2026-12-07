import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import worker_scheduler as scheduler


def valid_payload():
    return {
        "version": 2,
        "preprocessing": {"status": "ready"},
        "coverage": {"reviewed": 1, "total": 1},
        "summary": [{
            "evidence": [{
                "filingId": "filing",
                "anchor": "page-1",
                "quote": "Validated reviewed material",
            }]
        }],
        "findings": [],
        "score": 90,
    }


class SchedulerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.data_dir = Path(self.temp.name)
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(
            Path(scheduler.legacy.__file__).with_name("analysis-schema.sql").read_text()
        )
        if not any(row["name"] == "pipeline_version" for row in self.db.execute("PRAGMA table_info(report_runs)")):
            self.db.execute(
                "ALTER TABLE report_runs ADD COLUMN pipeline_version INTEGER NOT NULL DEFAULT 1"
            )
        self.db.execute("INSERT INTO companies VALUES('company','US','1','Example','')")
        self.db.execute(
            "INSERT INTO company_filings(id,company_id,source_key,market,url,title) "
            "VALUES('filing','company','US:filing','US','https://www.sec.gov/filing','Example')"
        )
        self.db.commit()

    def add_report(self, report_id, version=2, status="queued", payload=None):
        self.db.execute(
            "INSERT INTO report_runs(id,company_id,primary_id,filing_ids,pipeline_version,status,stage,created_at,payload) "
            "VALUES(?,?,?,?,?,?,?, ?,?)",
            (
                report_id,
                "company",
                "filing",
                '["filing"]',
                version,
                status,
                status,
                "2026-12-01",
                json.dumps(payload) if payload is not None else None,
            ),
        )
        self.db.commit()

    def run_until_idle(self, *, popen=None, killpg=None):
        with (
            patch.object(scheduler.legacy, "open_db", return_value=self.db),
            patch.object(scheduler.legacy, "DATA_DIR", self.data_dir),
            patch.object(scheduler.subprocess, "Popen", side_effect=popen),
            patch.object(scheduler.os, "killpg", side_effect=killpg),
            patch.object(scheduler.time, "sleep", side_effect=StopIteration),
            self.assertRaises(StopIteration),
        ):
            scheduler.run()

    def test_scheduler_runs_reports_only_and_never_uses_once(self):
        self.add_report("report")
        self.db.execute(
            "INSERT INTO analysis_jobs(id,source_key,market,filing_url,title,status,created_at,updated_at) "
            "VALUES('analysis','US:analysis','US','https://www.sec.gov/analysis','Analysis','queued','now','now')"
        )
        self.db.commit()

        def start(args, **kwargs):
            self.assertEqual(Path(args[1]).name, "report_worker.py")
            self.assertNotIn("--once", args)
            self.assertTrue(kwargs["start_new_session"])
            self.db.execute(
                "UPDATE report_runs SET status='partial',payload=? WHERE id='report'",
                (json.dumps(valid_payload()),),
            )
            self.db.commit()
            return SimpleNamespace(pid=123, wait=lambda timeout: 0)

        self.run_until_idle(popen=start)
        self.assertEqual(
            self.db.execute("SELECT status FROM analysis_jobs WHERE id='analysis'").fetchone()[0],
            "queued",
        )
        self.assertEqual(
            self.db.execute("SELECT status FROM report_runs WHERE id='report'").fetchone()[0],
            "partial",
        )

    def test_scheduler_timeout_cleans_up_before_preserving_valid_partial(self):
        self.add_report("report")
        waits = []
        signals = []

        def wait(timeout):
            waits.append(timeout)
            if timeout == scheduler.WORKER_TIMEOUT:
                raise scheduler.subprocess.TimeoutExpired("report worker", timeout)
            self.db.execute(
                "UPDATE report_runs SET status='running',payload=? WHERE id='report'",
                (json.dumps(valid_payload()),),
            )
            self.db.commit()
            return 0

        self.run_until_idle(
            popen=lambda *_args, **_kwargs: SimpleNamespace(pid=123, wait=wait),
            killpg=lambda _pid, sig: signals.append(sig),
        )

        row = self.db.execute(
            "SELECT status,stage,error,payload FROM report_runs WHERE id='report'"
        ).fetchone()
        self.assertEqual(waits, [scheduler.WORKER_TIMEOUT, 5])
        self.assertEqual(signals, [scheduler.signal.SIGTERM, scheduler.signal.SIGKILL])
        self.assertEqual(row["status"], "partial")
        self.assertEqual(row["stage"], "finished")
        self.assertIn("deadline", row["error"])
        self.assertTrue(scheduler.usable_payload(json.loads(row["payload"])))

    def test_restart_recovers_only_a_post_gate_usable_checkpoint(self):
        self.add_report("ready", status="running", payload=valid_payload())
        self.add_report(
            "pre-gate",
            status="running",
            payload={
                "version": 2,
                "preprocessing": {"status": "diagnostic"},
                "coverage": {"reviewed": 1, "total": 1},
                "findings": [{"evidence": [{"quote": "stale"}]}],
                "score": 12,
                "diagnostic": {
                    "stage": "translating",
                    "filingId": "filing",
                    "reasonCode": "translation_failed",
                    "message": "translation is unavailable",
                },
            },
        )
        self.db.execute(
            "INSERT INTO company_assessments VALUES('company','unchanged','before')"
        )
        self.db.commit()

        self.run_until_idle()

        ready = self.db.execute(
            "SELECT status FROM report_runs WHERE id='ready'"
        ).fetchone()[0]
        invalid = self.db.execute(
            "SELECT status,payload,error FROM report_runs WHERE id='pre-gate'"
        ).fetchone()
        self.assertEqual(ready, "partial")
        self.assertEqual(invalid["status"], "unavailable")
        payload = json.loads(invalid["payload"])
        self.assertEqual(payload["diagnostic"]["stage"], "translating")
        self.assertNotIn("score", payload)
        self.assertNotIn("findings", payload)
        self.assertEqual(
            self.db.execute(
                "SELECT payload FROM company_assessments WHERE company_id='company'"
            ).fetchone()[0],
            "unchanged",
        )

    def test_scheduler_keeps_terminal_diagnostic_and_cleans_its_upload(self):
        payload = {
            "version": 2,
            "preprocessing": {
                "status": "unavailable",
                "diagnostic": {"stage": "extracting", "filingId": "filing", "reasonCode": "extraction_failed"},
            },
        }
        self.add_report("failed-report", status="unavailable", payload=payload)
        upload_id = "12345678-1234-1234-1234-123456789abc"
        self.db.execute(
            "INSERT INTO report_uploads VALUES(?,?,?,?,?,?,?,?,?,?)",
            (upload_id, "failed-report", "filing", "failed-report", "original.txt", "text/plain", "de", "a" * 64, 4, "2026-01-01"),
        )
        self.db.commit()
        upload = self.data_dir / f"{upload_id}.upload"
        upload.write_bytes(b"test")
        with patch.object(scheduler.legacy, "UPLOAD_DIR", self.data_dir):
            scheduler.fail_report(self.db, "failed-report", "Benchmark failed.")
        self.assertFalse(upload.exists())
        self.assertIsNone(self.db.execute("SELECT id FROM report_uploads").fetchone())
        self.assertEqual(json.loads(self.db.execute("SELECT payload FROM report_runs").fetchone()[0]), payload)

    def test_orphan_report_process_is_terminated_on_restart(self):
        self.add_report("running", status="running")
        pid_file = self.data_dir / ".report-worker.pid"
        pid_file.write_text("123", encoding="ascii")
        signals = []

        def killpg(pid, sig):
            signals.append(sig)
            if sig == 0:
                raise ProcessLookupError

        with patch.object(scheduler, "_worker_pid_matches", return_value=True):
            self.run_until_idle(killpg=killpg)

        self.assertEqual(signals, [scheduler.signal.SIGTERM, 0])
        self.assertFalse(pid_file.exists())
        self.assertEqual(
            self.db.execute("SELECT status FROM report_runs WHERE id='running'").fetchone()[0],
            "unavailable",
        )
        payload = json.loads(
            self.db.execute("SELECT payload FROM report_runs WHERE id='running'").fetchone()[0]
        )
        self.assertEqual(payload["diagnostic"]["filingId"], "")

    def test_legacy_queued_and_running_runs_are_superseded_not_retried(self):
        self.add_report("legacy-queued", version=1)
        self.add_report("legacy-running", version=1, status="running", payload=valid_payload())
        self.add_report("current")
        calls = []

        def start(args, **kwargs):
            calls.append(args)
            self.db.execute(
                "UPDATE report_runs SET status='partial',payload=? WHERE id='current'",
                (json.dumps(valid_payload()),),
            )
            self.db.commit()
            return SimpleNamespace(pid=123, wait=lambda timeout: 0)

        self.run_until_idle(popen=start)

        self.assertEqual(len(calls), 1)
        self.assertEqual(
            tuple(self.db.execute(
                "SELECT status,stage,payload FROM report_runs WHERE id='legacy-queued'"
            ).fetchone()),
            ("unavailable", "superseded", None),
        )
        self.assertEqual(
            tuple(self.db.execute(
                "SELECT status,stage,payload FROM report_runs WHERE id='legacy-running'"
            ).fetchone()),
            ("unavailable", "superseded", None),
        )

    def test_old_or_diagnostic_only_checkpoint_becomes_unavailable_with_bounded_diagnostic(self):
        payload = {
            "version": 2,
            "preprocessing": {"status": "ready"},
            "coverage": {"reviewed": 1, "total": 1},
            "summary": [],
            "diagnostic": {
                "stage": "reviewing",
                "filingId": "filing",
                "reasonCode": "review_failed",
                "message": "x" * 1000,
            },
        }
        self.add_report("stale", status="running", payload=payload)

        self.run_until_idle()

        row = self.db.execute(
            "SELECT status,error,payload FROM report_runs WHERE id='stale'"
        ).fetchone()
        self.assertEqual(row["status"], "unavailable")
        self.assertLessEqual(len(row["error"]), scheduler.DIAGNOSTIC_LIMIT)
        diagnostic = json.loads(row["payload"])["diagnostic"]
        self.assertEqual(set(diagnostic), {"stage", "filingId", "reasonCode", "message"})
        self.assertLessEqual(len(diagnostic["message"]), scheduler.DIAGNOSTIC_LIMIT)


if __name__ == "__main__":
    unittest.main()
