"""Prepare and publish a human-reviewed report using the saved source evidence."""

import argparse
import hashlib
import json
from pathlib import Path
import sqlite3
import sys

import analysis_worker as legacy
import report_worker as worker


def review_inputs(db, report_id):
    run = db.execute("SELECT * FROM report_runs WHERE id=?", (report_id,)).fetchone()
    if not run or run["status"] != "partial" or run["stage"] != "finished" or not run["payload"]:
        raise ValueError("Choose a finished partial report with saved results.")
    payload = json.loads(run["payload"])
    ids = json.loads(run["filing_ids"])
    filings = payload["filings"]
    if not ids or sorted(f["id"] for f in filings) != sorted(ids):
        raise ValueError("The report does not contain every selected filing.")
    documents, anchors = {}, {}
    for filing in filings:
        fid = filing["id"]
        if filing["status"] != "retrieved" or filing.get("coverage", {}).get("extractionGaps") is not False:
            raise ValueError(f"Filing {fid} is missing or has unreadable pages.")
        stored = db.execute(
            "SELECT source_path,anchors_path FROM library_documents WHERE filing_id=?", (fid,)
        ).fetchone()
        if not stored or Path(stored["source_path"]).name != stored["source_path"] or Path(stored["anchors_path"]).name != stored["anchors_path"]:
            raise ValueError(f"Filing {fid} has no saved source and anchors.")
        with (worker.LIBRARY / stored["source_path"]).open("rb") as source:
            source_hash = hashlib.file_digest(source, "sha256").hexdigest()
        if source_hash != filing.get("source", {}).get("sha256"):
            raise ValueError(f"Filing {fid} no longer matches the report source.")
        anchor_data = (worker.LIBRARY / stored["anchors_path"]).read_bytes()
        document_anchors = json.loads(anchor_data)
        if not document_anchors:
            raise ValueError(f"Filing {fid} has no citable passages.")
        anchors.update({(fid, a["id"]): a for a in document_anchors})
        documents[fid] = {
            "sourceSha256": source_hash,
            "anchorsSha256": hashlib.sha256(anchor_data).hexdigest(),
            "fullDocumentReviewed": False,
            "tablesVerified": False,
        }
    template = {
        "reportId": report_id,
        "reportSha256": hashlib.sha256(run["payload"].encode()).hexdigest(),
        "reviewer": "",
        "biasReviewComplete": False,
        "calibration": {"en": "", "de": ""},
        "documents": documents,
        **{key: payload[key] for key in worker.REPORT_COLLECTIONS},
    }
    return run, payload, template, anchors


def publish_review(db, report_id, approval):
    with db:
        db.execute("BEGIN IMMEDIATE")
        run, payload, template, anchors = review_inputs(db, report_id)
        if approval.get("reportId") != report_id or approval.get("reportSha256") != template["reportSha256"]:
            raise ValueError("The approval does not match this report version.")
        reviewer = approval.get("reviewer")
        calibration = approval.get("calibration")
        if not isinstance(reviewer, str) or not reviewer.strip():
            raise ValueError("Identify the human reviewer.")
        if not worker.bilingual(calibration):
            raise ValueError("Provide references to team-approved English and German calibration examples.")
        if approval.get("biasReviewComplete") is not True:
            raise ValueError("Confirm that the bias review is complete; a filing summary alone cannot be scored.")
        verified = {
            fid: {**doc, "fullDocumentReviewed": True, "tablesVerified": True}
            for fid, doc in template["documents"].items()
        }
        documents = approval.get("documents")
        if documents != verified or any(
            doc["fullDocumentReviewed"] is not True or doc["tablesVerified"] is not True
            for doc in documents.values()
        ):
            raise ValueError("Confirm full-document and table review for every matching source.")
        if not all(key in approval for key in worker.REPORT_COLLECTIONS):
            raise ValueError("Include all four reviewed result collections, using empty arrays where appropriate.")
        sections, rejected = worker.validate_output(
            approval, anchors, primary_id=run["primary_id"], prior_id=run["prior_id"]
        )
        if rejected:
            raise ValueError(f"{rejected} reviewed entries failed source or field validation.")
        sections["findings"] = worker.merge_findings(sections["findings"])

        payload.update(sections)
        for filing in payload["filings"]:
            filing["coverage"]["tablesVerified"] = True
        payload["coverage"]["complete"] = True
        payload["scoreGate"] = "approved"
        payload["score"] = worker.score(sections["findings"], complete=True, calibrated=True)
        payload["review"] = {
            "reviewer": reviewer.strip(),
            "biasReviewComplete": True,
            "calibration": calibration,
            "documents": verified,
            "reportSha256": template["reportSha256"],
        }
        payload["limits"] = {
            "en": "A human reviewer checked the complete selected filings and their tables. The score applies only to those filings.",
            "de": "Eine Person hat die ausgewählten Einreichungen und ihre Tabellen vollständig geprüft. Der Score gilt nur für diese Einreichungen.",
        }
        raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        size = len(raw.encode())
        growth = max(0, size - run["artifact_bytes"])
        if size > worker.MAX_REPORT_BYTES or (growth and worker.storage_bytes(db) + growth > legacy.MAX_STORAGE):
            raise ValueError("The reviewed report exceeds the available storage quota.")
        db.execute(
            "UPDATE report_runs SET payload=?,artifact_bytes=?,status='complete',error='',completed_at=? WHERE id=?",
            (raw, size, worker.now(), report_id),
        )
        db.execute(
            "DELETE FROM company_assessments WHERE company_id=? AND EXISTS "
            "(SELECT 1 FROM json_each(company_assessments.payload,'$.reportIds') WHERE value=?)",
            (run["company_id"], report_id),
        )
    return payload["score"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("report_id")
    parser.add_argument("--approval", type=Path, help="Reviewed JSON file; omit to print the review template.")
    args = parser.parse_args()
    db = legacy.open_db()
    try:
        if args.approval:
            approval = json.load(sys.stdin) if args.approval == Path("-") else json.loads(
                args.approval.read_text(encoding="utf-8")
            )
            if not isinstance(approval, dict):
                raise ValueError("The approval must be a JSON object.")
            score = publish_review(db, args.report_id, approval)
            print(f"Report {args.report_id} published with a bias score of {score}/100.")
        else:
            _, _, template, _ = review_inputs(db, args.report_id)
            print(json.dumps(template, ensure_ascii=False, indent=2))
    except (ValueError, OSError, KeyError, sqlite3.Error) as error:
        parser.exit(1, f"{error}\n")
    finally:
        db.close()


if __name__ == "__main__":
    main()
