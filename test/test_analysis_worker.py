import sys
import io
import json
import sqlite3
from contextlib import nullcontext
from types import SimpleNamespace
import tempfile
import unittest
import weakref
from urllib.error import HTTPError
from unittest.mock import patch
from pathlib import Path

MODULE = Path(__file__).parents[1] / "src" / "analysis_worker.py"
sys.path.insert(0,str(MODULE.parent))
import analysis_worker as worker


class TinyTokenizer:
    def __call__(self, text, **kwargs):
        offsets = [(0, 0)] + [(index, index + 1) for index in range(len(text))] + [(0, 0)]
        return {"offset_mapping": offsets}


class WordTokenizer:
    def __call__(self, text, **_kwargs):
        offsets = [(0, 0)]
        cursor = 0
        for token in text.split():
            start = text.find(token, cursor)
            offsets.append((start, start + len(token)))
            cursor = start + len(token)
        offsets.append((0, 0))
        return {"offset_mapping": offsets, "input_ids": [list(range(len(offsets) - 2))]}


class AnalysisWorkerTests(unittest.TestCase):
    def test_model_loaders_use_pinned_revisions_in_offline_cache(self):
        revisions = {
            worker.FINBERT_ID: "0bc2ac10dda6929bcb1f77ccc43c7ec5c424f031",
            worker.TRANSLATION_ID: "1a922f3b32a8e809e17a47d4b32142d8105924e5",
        }
        calls = []

        class Loader:
            def __init__(self, name):
                self.name = name

            def from_pretrained(self, model_id, **kwargs):
                calls.append((self.name, model_id, kwargs))
                return SimpleNamespace(eval=lambda: model)

        model = SimpleNamespace(eval=lambda: model)
        transformers = SimpleNamespace(
            AutoTokenizer=Loader("tokenizer"),
            AutoModelForSequenceClassification=Loader("classifier"),
            AutoModelForSeq2SeqLM=Loader("translator"),
        )
        with tempfile.TemporaryDirectory() as temp:
            Path(temp, "model-revisions.json").write_text(json.dumps(revisions))
            with patch.object(worker, "MODEL_CACHE", Path(temp)), \
                 patch.dict(sys.modules, {"transformers": transformers}), \
                 patch.dict(worker.os.environ, {"HF_HUB_OFFLINE": "1"}):
                worker.load_classifier()
                worker.ensure_translation(None, None, None)

        self.assertEqual([call[2]["revision"] for call in calls], [
            revisions[worker.FINBERT_ID], revisions[worker.FINBERT_ID],
            revisions[worker.TRANSLATION_ID], revisions[worker.TRANSLATION_ID],
        ])
        self.assertTrue(all(call[2]["local_files_only"] for call in calls))

    def test_model_loaders_refuse_to_resolve_unpinned_revisions(self):
        calls = []

        class Loader:
            def from_pretrained(self, *_args, **_kwargs):
                calls.append("loaded")
                return SimpleNamespace(eval=lambda: None)

        transformers = SimpleNamespace(
            AutoTokenizer=Loader(),
            AutoModelForSequenceClassification=Loader(),
            AutoModelForSeq2SeqLM=Loader(),
        )
        with tempfile.TemporaryDirectory() as temp, \
             patch.object(worker, "MODEL_CACHE", Path(temp)), \
             patch.dict(sys.modules, {"transformers": transformers}):
            with self.assertRaisesRegex(RuntimeError, "pinned revision"):
                worker.load_classifier()
            with self.assertRaisesRegex(RuntimeError, "pinned revision"):
                worker.ensure_translation(None, None, None)
        self.assertEqual(calls, [])

    def test_issuer_match_requires_entity_report_period_language_and_verified_catalog_link(self):
        publication = {"companyNameAtTimeOfPublication": "Siemens Aktiengesellschaft", "language": "de",
                       "title": "Konzernabschluss zum Geschäftsjahr vom 01.10.2023 bis zum 30.09.2024"}
        url = "https://assets.new.siemens.com/siemens/assets/api/uuid:verified/Siemens-Geschaftsbericht-2024.pdf"
        catalog = f'<a href="{url}">Annual report</a><a href="https://example.com/Siemens-Geschaftsbericht-2024.pdf">Wrong host</a>'.encode()
        with patch.object(worker, "download_document", side_effect=[(catalog, "text/html"), (b"%PDF-document", "application/pdf")]) as fetch, \
             patch.object(worker, "extract_document", return_value="Siemens AG financial statements 2024"):
            self.assertEqual(worker.issuer_report(publication), (b"%PDF-document", "Siemens AG financial statements 2024", url))
        self.assertEqual(fetch.call_args_list[0].args[0], "https://www.siemens.com/de-de/company/investor-relations/annual-reports/")
        for change in [{"companyNameAtTimeOfPublication": "Siemens Turbomachinery Equipment GmbH"}, {"title": "§§ 264 Abs. 3, 264b HGB zum Geschäftsjahr vom 01.10.2023 bis zum 30.09.2024"},
                       {"title": "Jahresabschluss und Konzernabschluss vom 01.10.2023 bis zum 30.09.2024"}, {"title": "Konzernabschluss 2024"},
                       {"title": "Konzernabschluss vom 01.01.2024 bis zum 31.12.2024"}, {"language": None}, {"companyNameAtTimeOfPublication": None}]:
            with self.subTest(change=change), patch.object(worker, "download_document") as fetch:
                self.assertIsNone(worker.issuer_report({**publication, **change}))
                fetch.assert_not_called()
        for catalog in [b'<a href="https://example.com/Siemens-Geschaftsbericht-2024.pdf">Untrusted</a>',
                        b'<a href="https://assets.ctfassets.net/other-tenant/Siemens-Geschaftsbericht-2024.pdf">Wrong tenant</a>',
                        b'<a href="https://assets.new.siemens.com/siemens/assets/api/uuid:x/Siemens-Annual-Report-2024.pdf">Wrong language</a>',
                        b'<a href="https://assets.new.siemens.com/siemens/assets/api/uuid:x/Siemens-Geschaftsbericht-2023.pdf">Wrong year</a>',
                        f'<a href="{url}">One</a><a href="{url.replace("verified", "other")}">Two</a>'.encode()]:
            with self.subTest(catalog=catalog), patch.object(worker, "download_document", return_value=(catalog, "text/html")) as fetch:
                self.assertIsNone(worker.issuer_report(publication))
                self.assertEqual(fetch.call_count, 1)

    def test_issuer_document_is_used_before_registry_content_and_failure_retains_registry_fallback(self):
        stream = json.dumps({"publication": {"publicationText": "Register text " * 60}})
        page = ('<script>self.__next_f.push(' + json.dumps([1, stream]) + ')</script>').encode()
        job = {"market": "DE", "filing_url": "https://www.unternehmensregister.de/de/publication?payload=abc"}
        with patch.object(worker, "fetch_document", return_value=(page, "text/html")) as fetch, \
             patch.object(worker, "issuer_report", return_value=(b"%PDF-content", "issuer text", "https://issuer.example/report.pdf")):
            source, text, urls = worker.filing_text(job)
        self.assertEqual(text, "issuer text")
        self.assertIn(b"%PDF-content", source)
        self.assertEqual(urls, ["https://issuer.example/report.pdf"])
        fetch.assert_called_once_with(job)
        with patch.object(worker, "fetch_document", return_value=(page, "text/html")), \
             patch.object(worker, "issuer_report", side_effect=worker.Unavailable("Catalog unavailable")):
            self.assertIn("Register text", worker.filing_text(job)[1])

    def test_source_urls_are_limited_to_known_publishers_and_records(self):
        sec = {"market": "US", "cik": "0000320193", "accession": "0000320193-26-000001",
               "filing_url": "https://www.sec.gov/Archives/edgar/data/320193/000032019326000001/a.htm"}
        self.assertEqual(worker.safe_url(sec), sec["filing_url"])
        sec["filing_url"] = "https://example.com/Archives/edgar/data/320193/000032019326000001/a.htm"
        with self.assertRaises(worker.Unavailable):
            worker.safe_url(sec)

    def test_extraction_strips_script_content_and_marks_short_content_unavailable(self):
        source = ("<html><script>do not extract this</script><p>" + "financial evidence " * 60 + "</p></html>").encode()
        text = worker.extract_document(source, "text/html")
        self.assertNotIn("do not extract", text)
        self.assertIn("financial evidence", text)
        with self.assertRaises(worker.Unavailable):
            worker.extract_document(b"too short", "text/plain")

    def test_download_retries_publisher_limits(self):
        url = "https://www.sec.gov/Archives/edgar/data/1/000000000126000001/a.htm"
        for status, headers, body, delay in [
            (502, {}, b"", 1), (503, {"Retry-After": "5"}, b"", 5),
            (503, {"Retry-After": "120"}, b"", None), (429, {}, b"", 1),
            (403, {}, b"Too many requests", 1), (403, {}, b"Forbidden", None),
        ]:
            with self.subTest(status=status, headers=headers, body=body):
                error_body = io.BytesIO(body)
                response = SimpleNamespace(geturl=lambda: url,
                    headers=SimpleNamespace(get_content_type=lambda: "text/plain"),
                    read=lambda _: next(chunks))
                chunks = iter([b"filing", b""])
                with patch.object(worker.urllib.request, "build_opener") as opener, \
                     patch.object(worker.time, "sleep") as sleep:
                    fetch = opener.return_value.open
                    fetch.side_effect = [HTTPError(url, status, "test", headers, error_body), nullcontext(response)]
                    if delay is None:
                        with self.assertRaises(worker.Unavailable):
                            worker.download_document(url)
                        sleep.assert_not_called()
                        self.assertEqual(fetch.call_count, 1)
                    else:
                        self.assertEqual(worker.download_document(url), (b"filing", "text/plain"))
                        sleep.assert_called_once_with(delay)
                        self.assertEqual(fetch.call_count, 2)
                    self.assertTrue(error_body.closed)

    def test_german_result_analyzes_linked_documents_not_listing_text(self):
        listing = ("<html><p>" + "listing metadata " * 70 + "</p>"
                   "<a href='/de/publication/123/report.pdf?download=1'>PDF</a>"
                   "<a href='https://example.org/report.pdf'>external</a></html>").encode()
        document_text = ("financial statement " * 70).encode()
        job = {"market": "DE", "filing_url": "https://www.unternehmensregister.de/de/publication/123"}
        with patch.object(worker, "fetch_document", side_effect=[(listing, "text/html"), (document_text, "text/plain")]):
            source, text, urls = worker.filing_text(job)
        self.assertIn("financial statement", text)
        self.assertNotIn("listing metadata", text)
        self.assertEqual(urls, ["https://www.unternehmensregister.de/de/publication/123/report.pdf?download=1"])
        self.assertIn(document_text, source)

    def test_german_listing_without_a_retrievable_document_is_unavailable(self):
        listing = ("<html><p>" + "listing metadata " * 70 + "</p></html>").encode()
        job = {"market": "DE", "filing_url": "https://www.unternehmensregister.de/de/publication/123"}
        with patch.object(worker, "fetch_document", return_value=(listing, "text/html")):
            with self.assertRaises(worker.Unavailable):
                worker.filing_text(job)

    def test_german_publication_uses_viewer_content_endpoint_without_analyzing_page_shell(self):
        job = {"market": "DE", "filing_url": "https://www.unternehmensregister.de/de/publication?payload=abc%2B123"}
        shell = ("<html><p>" + "navigation metadata " * 70 + "</p></html>").encode()
        document = ("<table><tr><td>" + "Aktien wurden erworben. " * 60 + "</td></tr></table>").encode()
        endpoint = "https://www.unternehmensregister.de/api/pub-html?payload=abc%2B123"
        with patch.object(worker, "fetch_document", side_effect=[(shell, "text/html"), (document, "text/plain")]) as fetch:
            source, text, urls = worker.filing_text(job)
        fetch.assert_called_with(job, endpoint)
        self.assertEqual(urls, [endpoint])
        self.assertIn(document, source)
        self.assertIn("Aktien wurden erworben.", text)
        self.assertNotIn("navigation", text)
        for content in [b"<html><p>Bitte melden Sie sich an</p></html>", b"<html><p>Loading</p></html>"]:
            with self.subTest(content=content), patch.object(worker, "fetch_document", side_effect=[(shell, "text/html"), (content, "text/html")]):
                with self.assertRaises(worker.Unavailable):
                    worker.filing_text(job)

    def test_german_embedded_publication_is_extracted_without_fetching_missing_document_endpoint(self):
        body = '<p>Gläubiger erhalten "Sicherheit". ÄÖÜß &amp; Rechte. </p>' * 30
        stream = 'd:' + json.dumps({"publication": {"publicationText": body}})
        chunks = [stream[:150], stream[150:]]
        source = ('<p>navigation metadata</p>' + ''.join(
            '<script>self.__next_f.push(' + json.dumps([1, chunk]) + ')</script>' for chunk in chunks)).encode()
        job = {"market": "DE", "filing_url": "https://www.unternehmensregister.de/de/publication?payload=abc"}
        with patch.object(worker, "fetch_document", return_value=(source, "text/html")) as fetch:
            original, text, urls = worker.filing_text(job)
        fetch.assert_called_once_with(job)
        self.assertEqual(original, source)
        self.assertEqual(urls, [job["filing_url"]])
        self.assertIn('Gläubiger erhalten "Sicherheit". ÄÖÜß & Rechte.', text)
        self.assertNotIn("navigation", text)

    def test_short_embedded_notice_reports_insufficient_text_instead_of_download_failure(self):
        stream = json.dumps({"publication": {"publicationText": "Mitteilung " * 86}})
        source = ('<script>self.__next_f.push(' + json.dumps([1, stream]) + ')</script>').encode()
        job = {"market": "DE", "filing_url": "https://www.unternehmensregister.de/de/publication?payload=abc"}
        with patch.object(worker, "fetch_document", return_value=(source, "text/html")) as fetch:
            with self.assertRaisesRegex(worker.Unavailable, "too little readable text"):
                worker.filing_text(job)
        fetch.assert_called_once_with(job)
        for source in [b'<p>listing metadata</p>', b'<script>self.__next_f.push(invalid)</script>',
                       b'<script>self.__next_f.push([1, "\\\"publicationText\\\":\\\"\\\\xinvalid\\\""])</script>']:
            self.assertEqual(worker.german_publication(source), {})

    def test_german_content_fetch_is_limited_to_the_selected_publication_payload(self):
        job = {"market": "DE", "filing_url": "https://www.unternehmensregister.de/de/publication?payload=abc"}
        endpoint = worker.german_content_url(job)
        response = SimpleNamespace(geturl=lambda: endpoint, headers=SimpleNamespace(get_content_type=lambda: "text/plain"),
                                   read=unittest.mock.Mock(side_effect=[b"document", b""]))
        opener = SimpleNamespace(open=unittest.mock.Mock(return_value=nullcontext(response)))
        with patch.object(worker.urllib.request, "build_opener", return_value=opener):
            self.assertEqual(worker.fetch_document(job, endpoint), (b"document", "text/plain"))
            for target in [endpoint + "other", endpoint.replace("/pub-html", "/other"), endpoint.replace("www.unternehmensregister.de", "example.com")]:
                with self.subTest(target=target), self.assertRaises(worker.Unavailable):
                    worker.fetch_document(job, target)
        self.assertEqual(opener.open.call_count, 1)
        for path in ["/de/deposits?payload=abc", "/de/publication?payload=abc&payload=def", "/de/publication?payload="]:
            self.assertIsNone(worker.german_content_url({**job, "filing_url": "https://www.unternehmensregister.de" + path}))

    def test_passages_are_split_without_losing_source_characters(self):
        text = "abcdefghij"
        chunks = worker.chunk_text(TinyTokenizer(), text, max_tokens=4)
        self.assertEqual("".join(chunks), text)

    def test_translation_tokenizer_without_offsets_uses_bounded_chunks_without_losing_text(self):
        def tokenizer(text, **_kwargs):
            return {"input_ids": list(range(len(text)))}
        text = "Der Umsatz ist gestiegen. ÄÖÜß\n" * 70
        chunks = worker.chunk_text(tokenizer, text, max_tokens=448)
        self.assertGreater(len(chunks), 1)
        self.assertTrue(all(0 < len(chunk) <= 500 for chunk in chunks))
        self.assertEqual("".join(chunks), text)

    def test_finbert_label_mapping_returns_all_three_probabilities(self):
        class Scores:
            shape = (1, 3)
            def __getitem__(self, _index): return self
            def tolist(self): return [0.1, 0.8, 0.1]
        class Torch:
            inference_mode = staticmethod(nullcontext)
            softmax = staticmethod(lambda _logits, dim: Scores())
        class Model:
            def __call__(self, **_inputs): return SimpleNamespace(logits=Scores())
        class Tokenizer:
            def __call__(self, *_args, **_kwargs): return {"input_ids": SimpleNamespace(shape=(1, 4))}
        result = worker.classify(Torch(), Tokenizer(), Model(), "falling revenue")
        self.assertEqual(result["label"], "negative")
        self.assertEqual(set(result["scores"]), {"positive", "negative", "neutral"})

    def test_open_db_migrates_legacy_rows_once_and_preserves_history(self):
        with tempfile.TemporaryDirectory() as temp:
            db_path = Path(temp) / "analysis.sqlite"
            old = sqlite3.connect(db_path)
            old.executescript("""
                CREATE TABLE companies(id TEXT PRIMARY KEY, market TEXT, identity TEXT, name TEXT, ticker TEXT);
                CREATE TABLE analysis_jobs(
                    id TEXT PRIMARY KEY, source_key TEXT UNIQUE, market TEXT, filing_url TEXT,
                    cik TEXT DEFAULT '', accession TEXT DEFAULT '', title TEXT, form_type TEXT DEFAULT '',
                    status TEXT, error TEXT DEFAULT '', result_path TEXT DEFAULT '',
                    artifact_bytes INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT, completed_at TEXT DEFAULT ''
                );
                CREATE TABLE report_runs(
                    id TEXT PRIMARY KEY, company_id TEXT, primary_id TEXT, prior_id TEXT,
                    filing_ids TEXT, status TEXT, stage TEXT, error TEXT DEFAULT '',
                    created_at TEXT, completed_at TEXT DEFAULT '', payload TEXT, artifact_bytes INTEGER DEFAULT 0
                );
                CREATE TABLE company_assessments(
                    company_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at TEXT NOT NULL
                );
                INSERT INTO companies VALUES('c', 'US', '1', 'Example', '');
                INSERT INTO report_runs(id,company_id,primary_id,filing_ids,status,stage,created_at)
                    VALUES('queued','c','f','["f"]','queued','queued','2026-01-01');
                INSERT INTO report_runs(id,company_id,primary_id,filing_ids,status,stage,created_at)
                    VALUES('running','c','f','["f"]','running','reviewing','2026-01-01');
                INSERT INTO report_runs(id,company_id,primary_id,filing_ids,status,stage,created_at)
                    VALUES('complete','c','f','["f"]','complete','finished','2026-01-01');
                INSERT INTO analysis_jobs(id,source_key,market,filing_url,title,status,result_path,artifact_bytes,created_at,updated_at)
                    VALUES('active','a','US','https://www.sec.gov/x','Active','classifying','',0,'2026-01-01','2026-01-01');
                INSERT INTO analysis_jobs(id,source_key,market,filing_url,title,status,result_path,artifact_bytes,created_at,updated_at)
                    VALUES('history','h','US','https://www.sec.gov/y','History','complete','history.json',123,'2025-01-01','2025-01-01');
                INSERT INTO company_assessments VALUES('c','{"old":true}','2026-01-01');
            """)
            old.close()

            with patch.object(worker, "DB_PATH", db_path):
                db = worker.open_db()
                self.assertEqual(db.execute("PRAGMA user_version").fetchone()[0], 2)
                columns = {row["name"] for row in db.execute("PRAGMA table_info(report_runs)")}
                self.assertTrue({"pipeline_version", "upload_ids"} <= columns)
                reports = {
                    row["id"]: row["status"]
                    for row in db.execute(
                        "SELECT id,status FROM report_runs WHERE id IN ('queued','running')"
                    )
                }
                self.assertEqual(reports, {"queued": "unavailable", "running": "unavailable"})
                self.assertEqual(
                    db.execute("SELECT status FROM report_runs WHERE id='complete'").fetchone()[0],
                    "complete",
                )
                self.assertEqual(
                    db.execute("SELECT status FROM analysis_jobs WHERE id='active'").fetchone()[0],
                    "unavailable",
                )
                history = db.execute(
                    "SELECT status,result_path,artifact_bytes FROM analysis_jobs WHERE id='history'"
                ).fetchone()
                self.assertEqual(tuple(history), ("complete", "history.json", 123))
                self.assertIsNone(db.execute("SELECT * FROM company_assessments").fetchone())
                db.execute("INSERT INTO company_assessments VALUES('c','{\"new\":true}','2026-02-01')")
                db.commit()
                db.close()

                reopened = worker.open_db()
                self.assertEqual(reopened.execute("PRAGMA user_version").fetchone()[0], 2)
                self.assertEqual(
                    reopened.execute("SELECT payload FROM company_assessments WHERE company_id='c'").fetchone()[0],
                    '{"new":true}',
                )
                self.assertEqual(
                    reopened.execute("SELECT status FROM report_runs WHERE id='queued'").fetchone()[0],
                    "unavailable",
                )
                reopened.close()

    def test_translation_rejects_generation_capped_with_forced_eos(self):
        torch = SimpleNamespace(inference_mode=nullcontext)
        tokenizer = lambda *_args, **_kwargs: {"input_ids": SimpleNamespace(shape=(1, 40))}
        model = SimpleNamespace(generate=lambda **kwargs: SimpleNamespace(shape=(1, kwargs["max_new_tokens"] + 1)))
        with self.assertRaisesRegex(worker.Unavailable, "translation exceeded the output limit"):
            worker.translate_text(torch, tokenizer, model, "Umsatz steigt.")

    def test_prepare_report_excerpts_uses_source_language_and_exact_keys(self):
        events, stages, translated = [], [], []
        translator_refs = []
        classifier = SimpleNamespace(config=SimpleNamespace(_commit_hash="a" * 40))
        class Model:
            def __init__(self, revision):
                self.config = SimpleNamespace(_commit_hash=revision)

        fake_torch = SimpleNamespace(
            set_num_threads=lambda _: None,
            set_num_interop_threads=lambda _: None,
            backends=SimpleNamespace(mkldnn=SimpleNamespace(enabled=False)),
        )

        def ensure_translation(*_args):
            events.append("load-translator")
            model, tokenizer = Model("b" * 40), WordTokenizer()
            translator_refs.extend((weakref.ref(model), weakref.ref(tokenizer)))
            return model, tokenizer

        def translate(_torch, _tokenizer, _model, text):
            translated.append(text)
            events.append("translate")
            return "English: " + text

        def load_classifier():
            self.assertTrue(all(ref() is None for ref in translator_refs))
            events.append("load-classifier")
            return WordTokenizer(), classifier

        def classify(_torch, _tokenizer, _model, _text):
            events.append("classify")
            return {
                "label": "neutral",
                "scores": {"positive": 0.1, "negative": 0.2, "neutral": 0.7},
            }

        excerpts = [
            {"filingId": "de-filing", "anchor": "a-1", "start": 20, "end": 41, "text": "Umsatz steigt"},
            {"filingId": "de-filing", "anchor": "a-2", "start": 50, "end": 70, "text": "Kosten sinken"},
            {"filingId": "en-filing", "anchor": "e-1", "start": 2, "end": 14, "text": "Revenue grows"},
        ]
        with patch.dict(sys.modules, {"torch": fake_torch}), \
             patch.object(worker, "ensure_translation", side_effect=ensure_translation) as load_translation, \
             patch.object(worker, "translate_text", new=translate), \
             patch.object(worker, "load_classifier", side_effect=load_classifier), \
             patch.object(worker, "classify", side_effect=classify):
            result, provenance = worker.prepare_report_excerpts(
                excerpts,
                {"de-filing": "de", "en-filing": "en"},
                lambda stage, fid: stages.append((stage, fid)),
                1e20,
            )

        self.assertEqual(stages, [
            ("translating", "de-filing"),
            ("classifying", "de-filing"),
            ("classifying", "en-filing"),
        ])
        self.assertEqual(load_translation.call_count, 1)
        self.assertEqual(translated, ["Umsatz steigt", "Kosten sinken"])
        self.assertEqual(
            list(result),
            [("de-filing", "a-1", 20, 41), ("de-filing", "a-2", 50, 70), ("en-filing", "e-1", 2, 14)],
        )
        self.assertEqual(result[("de-filing", "a-1", 20, 41)]["english"], "English: Umsatz steigt")
        self.assertEqual(result[("de-filing", "a-2", 50, 70)]["english"], "English: Kosten sinken")
        self.assertIsNone(result[("en-filing", "e-1", 2, 14)]["english"])
        self.assertEqual(
            result[("en-filing", "e-1", 2, 14)]["probabilities"],
            {"positive": 0.1, "negative": 0.2, "neutral": 0.7},
        )
        self.assertEqual(events[0], "load-translator")
        self.assertLess(events.index("translate"), events.index("load-classifier"))
        from report_worker import validate_preprocessing

        self.assertEqual(provenance["finbertRevision"], "a" * 40)
        self.assertEqual(provenance["translationRevision"], "b" * 40)
        validate_preprocessing(excerpts, {"de-filing": "de", "en-filing": "en"}, (result, provenance))

    def test_translation_keeps_a_token_bounded_passage_whole_without_offsets(self):
        class SlowTokenizer(WordTokenizer):
            def __call__(self, text, **kwargs):
                if kwargs.get("return_offsets_mapping"):
                    raise NotImplementedError
                return super().__call__(text, **kwargs)

        text = "Umsatz und Kosten blieben stabil. " * 16
        self.assertGreater(len(text), 500)
        self.assertEqual(worker._bounded_chunks(SlowTokenizer(), text, 448), [text])

    def test_prepare_report_excerpts_token_weights_chunks_and_releases_models(self):
        translator_refs, classifier_refs = [], []
        classifier_inputs = []
        fake_torch = SimpleNamespace(
            set_num_threads=lambda _: None,
            set_num_interop_threads=lambda _: None,
            backends=SimpleNamespace(mkldnn=SimpleNamespace(enabled=False)),
        )

        class Model:
            def __init__(self, revision):
                self.config = SimpleNamespace(_commit_hash=revision)

        def ensure_translation(*_args):
            model, tokenizer = Model("translation-pin"), WordTokenizer()
            translator_refs.extend((weakref.ref(model), weakref.ref(tokenizer)))
            return model, tokenizer

        def load_classifier():
            self.assertTrue(all(ref() is None for ref in translator_refs))
            model, tokenizer = Model("finbert-pin"), WordTokenizer()
            classifier_refs.extend((weakref.ref(model), weakref.ref(tokenizer)))
            return tokenizer, model

        def classify(_torch, _tokenizer, _model, text):
            classifier_inputs.append(text)
            if len(classifier_inputs) == 1:
                return {"label": "positive", "scores": {"positive": 1.0, "negative": 0.0, "neutral": 0.0}}
            return {"label": "negative", "scores": {"positive": 0.0, "negative": 1.0, "neutral": 0.0}}

        excerpt = {
            "filingId": "en-filing", "anchor": "long", "start": 0, "end": 3000,
            "text": " ".join(f"word{i}" for i in range(481)),
        }
        with patch.dict(sys.modules, {"torch": fake_torch}), \
             patch.object(worker, "ensure_translation", side_effect=ensure_translation), \
             patch.object(worker, "load_classifier", side_effect=load_classifier), \
             patch.object(worker, "classify", side_effect=classify) as classify_mock:
            result, _ = worker.prepare_report_excerpts(
                [excerpt], {"en-filing": "en"}, lambda *_: None, 1e20
            )
            classify_mock.reset_mock()

        item = result[("en-filing", "long", 0, 3000)]
        self.assertEqual([len(text.split()) for text in classifier_inputs], [480, 1])
        self.assertEqual(" ".join(classifier_inputs).split(), excerpt["text"].split())
        self.assertAlmostEqual(item["probabilities"]["positive"], 480 / 481)
        self.assertAlmostEqual(item["probabilities"]["negative"], 1 / 481)
        self.assertEqual(item["label"], "positive")
        self.assertIsNone(item["english"])
        self.assertEqual(translator_refs, [])
        self.assertTrue(all(ref() is None for ref in classifier_refs))

    def test_prepare_report_excerpts_rejects_incomplete_pieces_and_invalid_outputs(self):
        excerpt = {"filingId": "f", "anchor": "a", "start": 1, "end": 4, "text": "text"}
        for invalid in [{**excerpt, "text": ""}, {key: value for key, value in excerpt.items() if key != "end"}]:
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                worker.prepare_report_excerpts([invalid], {"f": "en"}, lambda *_: None, 1e20)

        fake_torch = SimpleNamespace(
            set_num_threads=lambda _: None,
            set_num_interop_threads=lambda _: None,
            backends=SimpleNamespace(mkldnn=SimpleNamespace(enabled=False)),
        )
        bad_outputs = [
            {"label": "mixed", "scores": {"positive": 1, "negative": 0, "neutral": 0}},
            {"label": "positive", "scores": {"positive": float("nan"), "negative": 0, "neutral": 1}},
            {"label": "positive", "scores": {"positive": 1.1, "negative": 0, "neutral": 0}},
            {"label": "positive", "scores": {"positive": 0.2, "negative": 0.2, "neutral": 0.2}},
        ]
        for output in bad_outputs:
            with self.subTest(output=output), patch.dict(sys.modules, {"torch": fake_torch}), \
                 patch.object(
                     worker, "load_classifier",
                     return_value=(WordTokenizer(), SimpleNamespace(config=SimpleNamespace(_commit_hash="finbert-pin"))),
                 ), \
                 patch.object(worker, "classify", return_value=output), \
                 self.assertRaises(ValueError):
                worker.prepare_report_excerpts(
                    [excerpt], {"f": "en"}, lambda *_: None, 1e20
                )


if __name__ == "__main__":
    unittest.main()
