"""Run an explicitly selected cached filing pair and record local resource observations."""

import argparse
import json
import os
from pathlib import Path
import resource
import signal
import subprocess
import sys
import time
import uuid
import analysis_worker as legacy


def main():
    parser = argparse.ArgumentParser(
        description="Run a local report benchmark; use a disposable analysis database."
    )
    parser.add_argument("--primary", required=True, help="Cached filing ID")
    parser.add_argument(
        "--prior", help="Optional cached comparable prior filing ID"
    )
    parser.add_argument(
        "--output", required=True, help="JSON result path, outside the source tree"
    )
    parser.add_argument(
        "--disposable",
        action="store_true",
        help="confirm ANALYSIS_DB_PATH and its artifact directory are disposable copies",
    )
    args = parser.parse_args()
    if not args.disposable:
        parser.error("Benchmark only against disposable database and artifact copies.")
    output_path = Path(args.output).resolve()
    if output_path.is_relative_to(Path(__file__).resolve().parents[1]):
        parser.error("Write benchmark output outside the source tree.")
    if output_path.exists() or not output_path.parent.is_dir():
        parser.error("Choose a new benchmark output file in an existing directory.")
    if not args.primary:
        parser.error("Choose a cached primary filing.")
    db = legacy.open_db()
    filings = [
        db.execute("SELECT * FROM company_filings WHERE id=?", (fid,)).fetchone()
        for fid in (args.primary, args.prior)
        if fid
    ]
    if not filings or any(f is None for f in filings):
        db.close()
        parser.error("Choose a cached primary filing.")
    if args.prior and (
        filings[0]["company_id"] != filings[1]["company_id"]
        or not filings[0]["form_type"]
        or filings[0]["form_type"] != filings[1]["form_type"]
        or not filings[0]["report_date"]
        or not filings[1]["report_date"]
        or filings[1]["report_date"] >= filings[0]["report_date"]
        or not filings[0]["filed_at"]
        or not filings[1]["filed_at"]
        or filings[1]["filed_at"] >= filings[0]["filed_at"]
    ):
        db.close()
        parser.error("Choose an earlier cached comparable filing for one company.")
    db.execute("BEGIN IMMEDIATE")
    if db.execute(
        "SELECT 1 FROM report_runs WHERE status IN ('queued','running')"
    ).fetchone():
        db.close()
        parser.error(
            "Finish queued reports and stop the scheduler before benchmarking."
        )
    rid = str(uuid.uuid4())
    db.execute(
        "INSERT INTO report_runs(id,company_id,primary_id,prior_id,filing_ids,status,stage,created_at) VALUES(?,?,?,?,?,'queued','benchmark',?)",
        (
            rid,
            filings[0]["company_id"],
            args.primary,
            args.prior,
            json.dumps([f["id"] for f in filings]),
            time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        ),
    )
    db.commit()
    db.close()
    started = time.monotonic()
    try:
        process = subprocess.Popen(
            [sys.executable, str(Path(__file__).with_name("report_worker.py"))],
            start_new_session=True,
        )
    except OSError as error:
        failure = f"Could not start benchmark worker: {error}"
        code = -1
    else:
        failure = "Benchmark process failed or exceeded the one-hour deadline."
        try:
            code = process.wait(timeout=3600)
        except subprocess.TimeoutExpired:
            code = -1
        finally:
            try:
                os.killpg(process.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait()
    if code != 0:
        db = legacy.open_db()
        previous = db.execute(
            "SELECT payload FROM report_runs WHERE id=?", (rid,)
        ).fetchone()
        db.execute(
            "UPDATE report_runs SET status=?,stage='finished',error=?,completed_at=? WHERE id=? AND status IN ('queued','running')",
            (
                "partial" if previous["payload"] else "unavailable",
                failure,
                time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                rid,
            ),
        )
        db.commit()
        db.close()
    db = legacy.open_db()
    row = db.execute(
        "SELECT status,error,payload FROM report_runs WHERE id=?", (rid,)
    ).fetchone()
    db.close()
    result = {
        "reportId": rid,
        "elapsedSeconds": round(time.monotonic() - started, 2),
        "peakChildKiB": resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss,
        "exitCode": code,
        "status": row["status"],
        "error": row["error"],
        "coverage": json.loads(row["payload"]).get("coverage")
        if row["payload"]
        else None,
        "qualityApproved": False,
        "note": "Memory is an observed child-process peak, not a hard limit. Run in the Compose 8 GiB / 4 CPU container. Team review of evidence and both languages is still required.",
    }
    with output_path.open("x", encoding="utf-8") as output:
        json.dump(result, output, indent=2)
        output.write("\n")
    print(json.dumps(result, indent=2))
    return (
        0
        if code == 0
        and result["status"] in {"partial", "complete"}
        and result["coverage"]
        and result["coverage"]["reviewed"] > 0
        else 1
    )


if __name__ == "__main__":
    sys.exit(main())
