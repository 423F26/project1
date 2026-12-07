"""Serialize report workers within the local resource ceiling."""

import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import time
import analysis_worker as legacy


WORKER_TIMEOUT = 3600
DIAGNOSTIC_LIMIT = 300


def _has_pipeline_version(db):
    return any(
        row["name"] == "pipeline_version"
        for row in db.execute("PRAGMA table_info(report_runs)")
    )


def _pipeline_version(row):
    try:
        return row["pipeline_version"]
    except (IndexError, KeyError):
        return 1


def usable_payload(payload):
    if not isinstance(payload, dict) or type(payload.get("version")) is not int or payload["version"] != 2:
        return False
    preprocessing = payload.get("preprocessing")
    if not isinstance(preprocessing, dict) or preprocessing.get("status") != "ready":
        return False
    coverage = payload.get("coverage")
    if not isinstance(coverage, dict):
        return False
    reviewed, total = coverage.get("reviewed"), coverage.get("total")
    if type(reviewed) is not int or type(total) is not int or not 0 < reviewed <= total:
        return False
    return any(
        isinstance(payload.get(key), list)
        and any(
            isinstance(item, dict)
            and isinstance(item.get("evidence"), list)
            and any(
                isinstance(evidence, dict)
                and isinstance(evidence.get("filingId"), str)
                and bool(evidence["filingId"])
                and isinstance(evidence.get("anchor"), str)
                and bool(evidence["anchor"])
                and isinstance(evidence.get("quote"), str)
                and bool(evidence["quote"].strip())
                for evidence in item["evidence"]
            )
            for item in payload[key]
        )
        for key in ("summary", "findings", "risks", "changes")
    )


def _load_payload(row):
    try:
        payload = json.loads(row["payload"]) if row["payload"] else None
    except (TypeError, ValueError):
        payload = None
    return payload if isinstance(payload, dict) else None


def _diagnostic(row, payload, reason_code, message):
    diagnostic = payload.get("diagnostic") if payload else None
    stage = diagnostic.get("stage") if isinstance(diagnostic, dict) else row["stage"]
    filing_id = diagnostic.get("filingId") if isinstance(diagnostic, dict) else ""
    code = diagnostic.get("reasonCode") if isinstance(diagnostic, dict) else reason_code
    detail = diagnostic.get("message") if isinstance(diagnostic, dict) else message
    return {
        "stage": stage[:64] if isinstance(stage, str) and stage else "unknown",
        "filingId": filing_id[:128] if isinstance(filing_id, str) else "",
        "reasonCode": code[:64]
        if isinstance(code, str) and re.fullmatch(r"[A-Za-z0-9_-]+", code)
        else reason_code,
        "message": detail[:DIAGNOSTIC_LIMIT]
        if isinstance(detail, str) and detail.strip()
        else message[:DIAGNOSTIC_LIMIT],
    }


def fail_report(db, run_id, message, reason_code="worker_failed"):
    row = db.execute("SELECT * FROM report_runs WHERE id=?", (run_id,)).fetchone()
    if row is None:
        return
    if row["status"] in ("complete", "unavailable", "failed") or (
        row["status"] == "partial" and row["stage"] == "finished"
    ):
        legacy.cleanup_report_uploads(db, run_id)
        return
    payload = _load_payload(row)
    if _pipeline_version(row) == 1:
        db.execute(
            "UPDATE report_runs SET status='unavailable',stage='superseded',error=?,payload=NULL,artifact_bytes=0,completed_at=? WHERE id=?",
            ("Previous report pipeline was superseded and will not be retried.", _now(), run_id),
        )
    elif usable_payload(payload):
        db.execute(
            "UPDATE report_runs SET status='partial',stage='finished',error=?,completed_at=? WHERE id=?",
            (message[:DIAGNOSTIC_LIMIT], _now(), run_id),
        )
    else:
        diagnostic = _diagnostic(row, payload, reason_code, message)
        raw = json.dumps({"version": 2, "diagnostic": diagnostic}, separators=(",", ":"))
        db.execute(
            "UPDATE report_runs SET status='unavailable',stage='finished',error=?,payload=?,artifact_bytes=?,completed_at=? WHERE id=?",
            (diagnostic["message"], raw, len(raw.encode()), _now(), run_id),
        )
    db.commit()
    legacy.cleanup_report_uploads(db, run_id)


def _now():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _pid_file():
    return Path(legacy.DATA_DIR) / ".report-worker.pid"


def _remove_pid_file(path):
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass


def _worker_pid_matches(pid):
    try:
        args = Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")
    except OSError:
        return False
    worker = os.fsencode(str(Path(__file__).with_name("report_worker.py").resolve()))
    return worker in args


def _group_exists(pid):
    try:
        os.killpg(pid, 0)
        return True
    except ProcessLookupError:
        return False


def recover_orphan_worker():
    pid_file = _pid_file()
    try:
        pid = int(pid_file.read_text(encoding="ascii").strip())
    except (OSError, ValueError):
        _remove_pid_file(pid_file)
        return
    try:
        if pid > 1 and _worker_pid_matches(pid):
            try:
                os.killpg(pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            deadline = time.monotonic() + 5
            while _group_exists(pid):
                if time.monotonic() >= deadline:
                    os.killpg(pid, signal.SIGKILL)
                    break
                time.sleep(0.1)
    finally:
        _remove_pid_file(pid_file)


def _cleanup_process(process):
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    exited = False
    try:
        process.wait(timeout=5)
        exited = True
    except subprocess.TimeoutExpired:
        pass
    # The worker can exit before its model server leaves the process group.
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    if not exited:
        process.wait()


def _cancel_legacy(db):
    if _has_pipeline_version(db):
        where = "pipeline_version=1 AND "
    else:
        where = ""
    db.execute(
        f"UPDATE report_runs SET status='unavailable',stage='superseded',error='Previous report pipeline was superseded and will not be retried.',payload=NULL,artifact_bytes=0,completed_at=? WHERE {where}status IN ('queued','running')",
        (_now(),),
    )
    db.commit()


def _recover_running(db):
    rows = db.execute("SELECT id FROM report_runs WHERE status='running'").fetchall()
    for row in rows:
        fail_report(db, row["id"], "Report worker stopped during restart.", "worker_restarted")


def _queued_report(db):
    if _has_pipeline_version(db):
        return db.execute(
            "SELECT id FROM report_runs WHERE status='queued' AND pipeline_version=2 ORDER BY created_at,id LIMIT 1"
        ).fetchone()
    return None


def run():
    recover_orphan_worker()
    db = legacy.open_db()
    _cancel_legacy(db)
    _recover_running(db)
    library = legacy.DATA_DIR / "library"
    if library.exists():
        known = {r[0] for r in db.execute("SELECT filing_id FROM library_documents")}
        for path in library.iterdir():
            identity = path.name.split(".", 1)[0]
            if path.is_file() and (identity not in known or path.name.endswith(".tmp")):
                path.unlink(missing_ok=True)
        for fid in known:
            if (
                not (library / (fid + ".source")).is_file()
                or not (library / (fid + ".anchors.json")).is_file()
            ):
                db.execute("DELETE FROM library_documents WHERE filing_id=?", (fid,))
        db.commit()
    while True:
        report = _queued_report(db)
        if not report:
            time.sleep(2)
            continue
        worker = Path(__file__).with_name("report_worker.py").resolve()
        child = None
        pid_file = _pid_file()
        timed_out = False
        try:
            child = subprocess.Popen(
                [sys.executable, str(worker)], start_new_session=True
            )
            pid_file.parent.mkdir(parents=True, exist_ok=True)
            try:
                pid_file.write_text(str(child.pid), encoding="ascii")
                try:
                    code = child.wait(timeout=WORKER_TIMEOUT)
                except subprocess.TimeoutExpired:
                    timed_out = True
                    code = -1
            finally:
                _cleanup_process(child)
                _remove_pid_file(pid_file)
            if code or timed_out:
                fail_report(
                    db,
                    report["id"],
                    "Report exceeded the one-hour deadline."
                    if timed_out
                    else f"Report worker exited with code {code}.",
                    "worker_timeout" if timed_out else "worker_failed",
                )
            else:
                row = db.execute(
                    "SELECT status,stage,payload FROM report_runs WHERE id=?", (report["id"],)
                ).fetchone()
                if row and (
                    row["status"] in ("queued", "running")
                    or row["status"] == "partial"
                    and row["stage"] != "finished"
                    and not usable_payload(_load_payload(row))
                ):
                    fail_report(
                        db, report["id"], "Report worker exited without finishing.", "worker_incomplete"
                    )
        except OSError as error:
            if child is not None:
                _cleanup_process(child)
                _remove_pid_file(pid_file)
            fail_report(
                db,
                report["id"],
                f"Could not start report worker ({type(error).__name__}).",
                "worker_start_failed",
            )


if __name__ == "__main__":
    run()
