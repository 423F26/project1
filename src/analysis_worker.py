"""Local filing retrieval and inference helpers for the report worker."""

from __future__ import annotations

import json
import gc
import math
import numbers
import os
import re
import sqlite3
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from html.parser import HTMLParser
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlencode, urljoin, urlsplit

MAX_DOWNLOAD = 25 * 1024 * 1024
MAX_TEXT_CHARS = 2_000_000
MAX_STORAGE = int(os.environ.get("MAX_ANALYSIS_STORAGE_BYTES", 25 * 1024**3))
DATA_DIR = Path(os.environ.get("ANALYSIS_DATA_DIR", "data/analysis"))
DB_PATH = Path(os.environ.get("ANALYSIS_DB_PATH", str(DATA_DIR / "analysis.sqlite")))
SOURCE_DIR = DATA_DIR / "documents"
TEMP_DIR = DATA_DIR / "tmp"
UPLOAD_DIR = DATA_DIR / "uploads"
FINBERT_ID = "ProsusAI/finbert"
TRANSLATION_ID = "Helsinki-NLP/opus-mt-de-en"
MODEL_CACHE = Path(os.environ.get("MODEL_CACHE", "data/models"))
SEC_AGENT = os.environ.get("SEC_USER_AGENT", "FinancialBiasDetector/0.2.3 (charles.smith26@student.montana.edu)")
ACCESSION = re.compile(r"^\d{10}-\d{2}-\d{6}$")
CIK = re.compile(r"^\d{10}$")
OWNERSHIP_FORMS = {"3", "3/A", "4", "4/A", "5", "5/A"}
OWNERSHIP_RENDER = re.compile(r"xslF345X[0-9]+/[A-Za-z0-9._-]+\.xml")
BLOCK_TAGS = {"p", "div", "section", "article", "li", "tr", "td", "th", "h1", "h2", "h3", "h4", "br"}
SKIP_TAGS = {"script", "style", "svg", "noscript", "head"}


class Unavailable(Exception):
    """The referenced document cannot be safely analyzed as received."""


class SameHostRedirect(urllib.request.HTTPRedirectHandler):
    max_redirections = 3
    max_repeats = 3

    def redirect_request(self, request: Any, response: Any, code: int, message: str,
                         headers: Any, new_url: str) -> Any:
        from urllib.parse import urlparse

        old, new = urlparse(request.full_url), urlparse(new_url)
        if new.scheme != "https" or new.netloc != old.netloc:
            raise Unavailable("The filing redirected outside its publisher host.")
        return super().redirect_request(request, response, code, message, headers, new_url)


class TextExtractor(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self.skip = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in SKIP_TAGS:
            self.skip += 1
        elif not self.skip and tag in BLOCK_TAGS:
            self.parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag in SKIP_TAGS and self.skip:
            self.skip -= 1
        elif not self.skip and tag in BLOCK_TAGS:
            self.parts.append("\n")

    def handle_data(self, data: str) -> None:
        if not self.skip:
            self.parts.append(data)


class DocumentLinks(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.links: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag == "a":
            href = dict(attrs).get("href")
            if href:
                self.links.append(href)


def safe_url(job: sqlite3.Row) -> str:
    from urllib.parse import urlsplit

    url = urlsplit(job["filing_url"])
    if url.scheme != "https" or url.username or url.password or url.fragment:
        raise Unavailable("The filing URL is invalid.")
    if job["market"] == "US":
        if url.hostname != "www.sec.gov" or not CIK.fullmatch(job["cik"] or "") or not ACCESSION.fullmatch(job["accession"] or ""):
            raise Unavailable("The SEC filing reference is invalid.")
        directory = job["accession"].replace("-", "")
        prefix = f"/Archives/edgar/data/{int(job['cik'])}/{directory}/"
        filename = url.path[len(prefix):] if url.path.startswith(prefix) else ""
        rendered_ownership = (
            OWNERSHIP_RENDER.fullmatch(filename) and job["form_type"] in OWNERSHIP_FORMS
        )
        if not filename or ".." in filename or url.query or not (
            re.fullmatch(r"[A-Za-z0-9._-]+", filename) or rendered_ownership
        ):
            raise Unavailable("The SEC filing location is invalid.")
    elif job["market"] == "DE":
        if url.hostname != "www.unternehmensregister.de" or not re.match(r"^/de/(?:publication|deposits|registerPortalAdvice)(?:/|$)", url.path):
            raise Unavailable("The German register reference is invalid.")
    else:
        raise Unavailable("The filing market is unsupported.")
    return job["filing_url"]


def german_content_url(job: sqlite3.Row) -> str | None:
    url = urlsplit(safe_url(job))
    payloads = parse_qs(url.query).get("payload", [])
    if job["market"] == "DE" and url.path == "/de/publication" and len(payloads) == 1:
        return "https://www.unternehmensregister.de/api/pub-html?" + urlencode({"payload": payloads[0]})
    return None


def fetch_document(job: sqlite3.Row, target_url: str | None = None) -> tuple[bytes, str]:
    url = safe_url(job)
    if target_url:
        parsed = urlsplit(target_url)
        if job["market"] != "DE" or parsed.scheme != "https" or parsed.netloc != "www.unternehmensregister.de" or parsed.fragment or not (re.match(r"^/de/(?:publication|deposits|registerPortalAdvice)(?:/|$)", parsed.path) or target_url == german_content_url(job)):
            raise Unavailable("The linked document is outside the German register.")
        url = target_url
    headers = {"User-Agent": SEC_AGENT if job["market"] == "US" else "FinancialBiasDetector/0.2.3",
               "Accept": "text/html,application/xhtml+xml,application/pdf,text/plain,application/xml"}
    return download_document(url, headers)


def download_document(url: str, headers: dict[str, str] | None = None) -> tuple[bytes, str]:
    opener = urllib.request.build_opener(SameHostRedirect())
    for attempt in range(4):
        try:
            with opener.open(urllib.request.Request(url, headers=headers or {"User-Agent": "FinancialBiasDetector/0.2.3"}), timeout=20) as response:
                final = response.geturl()
                if final.split("/", 3)[:3] != url.split("/", 3)[:3]:
                    raise Unavailable("The filing redirected outside its publisher host.")
                content_type = response.headers.get_content_type().lower()
                chunks, size = [], 0
                while True:
                    block = response.read(64 * 1024)
                    if not block:
                        break
                    size += len(block)
                    if size > MAX_DOWNLOAD:
                        raise Unavailable("The filing exceeds the 25 MiB download limit.")
                    chunks.append(block)
                return b"".join(chunks), content_type
        except urllib.error.HTTPError as error:
            with error:
                retry_after = error.headers.get("Retry-After") if error.headers else None
                limited = error.code in (429, 503) or error.code == 403 and bool(retry_after)
                if error.code == 403 and not limited and urlsplit(url).hostname == "www.sec.gov":
                    try:
                        message = error.read(4096).decode("utf-8", errors="replace").lower()
                    except OSError as read_error:
                        raise Unavailable("The filing could not be retrieved.") from read_error
                    limited = any(phrase in message for phrase in ("rate threshold", "rate limit", "too many requests"))
            gateway_retry = error.code in (502, 504) and not retry_after and attempt == 0
            if not (limited or gateway_retry) or attempt == 3:
                raise Unavailable("The filing could not be retrieved.") from error
            delay = 2 ** attempt
            if retry_after:
                try:
                    delay = int(retry_after)
                except ValueError:
                    try:
                        retry_at = parsedate_to_datetime(retry_after)
                        if retry_at.tzinfo is None:
                            retry_at = retry_at.replace(tzinfo=timezone.utc)
                        delay = (retry_at - datetime.now(timezone.utc)).total_seconds()
                    except (TypeError, ValueError, OverflowError):
                        pass
            # shortcut: stop this run for longer publisher cooldowns; use a durable retry queue if needed.
            if delay > 60:
                raise Unavailable("The publisher requested a longer retry delay.") from error
            time.sleep(max(0, delay))
        except (urllib.error.URLError, TimeoutError, OSError) as error:
            raise Unavailable("The filing could not be retrieved.") from error


def extract_document(data: bytes, content_type: str, *, require_minimum: bool = True) -> str:
    if data.startswith(b"%PDF-") or content_type == "application/pdf":
        try:
            from pypdf import PdfReader

            reader = PdfReader(__import__("io").BytesIO(data), strict=True)
            if reader.is_encrypted or len(reader.pages) > 1000:
                raise Unavailable("The PDF is encrypted or exceeds the page limit.")
            parts = []
            total = 0
            for page in reader.pages:
                page_text = page.extract_text(extraction_mode="layout") or ""
                total += len(page_text)
                if total > MAX_TEXT_CHARS:
                    raise Unavailable("The filing exceeds the 2 million character extraction limit.")
                parts.append(page_text)
            text = "\n".join(parts)
        except Unavailable:
            raise
        except Exception as error:
            raise Unavailable("The PDF text could not be extracted.") from error
    elif content_type in {"text/html", "application/xhtml+xml", "application/xml", "text/xml", "text/plain"} or data.lstrip().startswith((b"<", b"<?xml")):
        try:
            source = data.decode("utf-8-sig", errors="replace")
            parser = TextExtractor()
            parser.feed(source)
            text = "\n".join(parser.parts)
            lowered = text.lower()
            if any(term in lowered for term in ("please log in to", "please sign in to", "bitte melden sie sich an", "zur anmeldung", "registrierung erforderlich")) and len(text) < 5000:
                raise Unavailable("The source requires registration to view the document.")
        except Unavailable:
            raise
        except Exception as error:
            raise Unavailable("The filing text could not be extracted.") from error
    else:
        raise Unavailable("This document format is not supported for text extraction.")
    text = re.sub(r"[\t\r\f\v ]+", " ", text)
    text = re.sub(r" *\n+ *", "\n", text).strip()
    if len(text) > MAX_TEXT_CHARS:
        raise Unavailable("The filing exceeds the 2 million character extraction limit.")
    if require_minimum and len(text.split()) < 100:
        raise Unavailable("The filing contains too little readable text for a complete review.")
    return text


def german_publication(source: bytes) -> dict[str, Any]:
    chunks = []
    for script in re.findall(r"<script\b[^>]*>(.*?)</script\s*>", source.decode("utf-8-sig", errors="replace"), re.S | re.I):
        prefix = "self.__next_f.push("
        if not script.startswith(prefix):
            continue
        try:
            chunk, _ = json.JSONDecoder().raw_decode(script[len(prefix):])
        except ValueError:
            continue
        if isinstance(chunk, list) and len(chunk) == 2 and chunk[0] == 1 and isinstance(chunk[1], str):
            chunks.append(chunk[1])
    # Read the selected publication's metadata and body; never execute page scripts.
    stream = "".join(chunks)
    publications = []
    for match in re.finditer(r'"publication"\s*:\s*', stream):
        try:
            publication, _ = json.JSONDecoder().raw_decode(stream[match.end():])
        except ValueError:
            continue
        if isinstance(publication, dict):
            publications.append(publication)
    return publications[0] if len(publications) == 1 else {}


def filing_text(job: sqlite3.Row, *, require_minimum: bool = True) -> tuple[bytes, str, list[str]]:
    source, content_type = fetch_document(job)
    if job["market"] != "DE" or content_type not in {"text/html", "application/xhtml+xml"}:
        return source, extract_document(source, content_type, require_minimum=require_minimum), [job["filing_url"]]

    publication = german_publication(source)
    try:
        issuer = issuer_report(publication)
    except Unavailable:
        issuer = None
    if issuer:
        data, text, document_url = issuer
        if len(source) + len(data) > MAX_DOWNLOAD:
            raise Unavailable("The filing exceeds the 25 MiB download limit.")
        return source + b"\n\n--- issuer document ---\n\n" + data, text, [document_url]
    embedded = publication.get("publicationText")
    if isinstance(embedded, str) and embedded:
        return source, extract_document(embedded.encode("utf-8"), "text/html"), [job["filing_url"]]

    links = DocumentLinks()
    links.feed(source.decode("utf-8-sig", errors="replace"))
    base = urlsplit(job["filing_url"])
    candidates = []
    for href in links.links:
        target = urljoin(job["filing_url"], href)
        parsed = urlsplit(target)
        if parsed.hostname != base.hostname or parsed.scheme != "https" or not re.search(r"\.(?:pdf|xhtml?|xml|txt|docx?|xlsx?|csv|zip|tiff?)$", parsed.path, re.I):
            continue
        if target not in candidates:
            candidates.append(target)
            if len(candidates) > 5:
                raise Unavailable("The German result links to too many filing documents for a complete review.")
    if not candidates:
        # The register's publication viewer loads its document from this public endpoint.
        content_url = german_content_url(job)
        if not content_url:
            raise Unavailable("The German result page contains no directly retrievable filing document.")
        candidates.append(content_url)

    texts, sources, urls = [], [source], []
    total = len(source)
    for target in candidates:
        data, kind = fetch_document(job, target)
        text = extract_document(data, kind, require_minimum=False)
        total += len(data)
        if total > MAX_DOWNLOAD:
            raise Unavailable("The German filing documents exceed the 25 MiB download limit.")
        texts.append(text)
        sources.append(data)
        urls.append(target)
    text = "\n\n".join(texts)
    if len(text.split()) < 100:
        raise Unavailable("The German filing documents contain too little readable text for a complete review.")
    return b"\n\n--- linked filing document ---\n\n".join(sources), text, urls


def issuer_report(publication: dict[str, Any]) -> tuple[bytes, str, str] | None:
    # shortcut: verified Siemens annual reports only; add issuer adapters after verifying their catalogs and entity/report identity.
    company, title = publication.get("companyNameAtTimeOfPublication"), publication.get("title")
    if not isinstance(company, str) or not isinstance(title, str) or company.casefold() not in {"siemens aktiengesellschaft", "siemens ag"}:
        return None
    language = publication.get("language")
    title = title.casefold()
    standalone, consolidated = "jahresabschluss" in title, "konzernabschluss" in title
    dates = re.findall(r"\b(\d{2})\.(\d{2})\.(\d{4})\b", title)
    if language not in ("en", "de") or standalone == consolidated or len(dates) != 2:
        return None
    year = int(dates[1][2])
    if dates != [("01", "10", str(year - 1)), ("30", "09", str(year))]:
        return None
    locale = "de-de" if language == "de" else "en-us"
    catalog = f"https://www.siemens.com/{locale}/company/investor-relations/annual-reports/"
    page, kind = download_document(catalog)
    if kind not in {"text/html", "application/xhtml+xml"}:
        return None
    links = DocumentLinks()
    links.feed(page.decode("utf-8", errors="replace"))
    if standalone:
        pattern = rf"siemens-sag[-_]?{year}-{'d' if language == 'de' else 'e'}\.pdf"
    elif language == "de":
        pattern = rf"(?:siemens[-_](?:gb|jb|jahresbericht)[-_]?{year}|siemens-geschaftsbericht-{year}|siemens-annual-report-{year}-de|siemens_bericht_gj{year})\.pdf"
    else:
        pattern = rf"(?:siemens-annual-report-{year}|siemens-ar[-_]?{year}|siemens_report_fy{year}(?:__1_)?)\.pdf"
    candidates = set()
    for link in links.links:
        url = urljoin(catalog, link)
        parsed = urlsplit(url)
        trusted = (parsed.netloc == "assets.ctfassets.net" and parsed.path.startswith("/17si5cpawjzf/")) or (parsed.netloc == "assets.new.siemens.com" and parsed.path.startswith("/siemens/assets/api/uuid:"))
        if parsed.scheme == "https" and trusted and not parsed.query and not parsed.fragment and re.fullmatch(pattern, parsed.path.rsplit("/", 1)[-1], re.I):
            candidates.add(url)
    if len(candidates) != 1:
        return None
    url = candidates.pop()
    data, kind = download_document(url)
    if not data.startswith(b"%PDF-"):
        return None
    text = extract_document(data, kind)
    if not re.search(r"\bSiemens\s+(?:AG|Aktiengesellschaft)\b", text, re.I) or not re.search(rf"\b{year}\b", text):
        return None
    return data, text, url


def open_db() -> sqlite3.Connection:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(DB_PATH, timeout=5)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA busy_timeout=5000")
    db.execute("PRAGMA journal_mode=WAL")
    db.executescript(Path(__file__).with_name("analysis-schema.sql").read_text(encoding="utf-8"))
    db.execute("BEGIN IMMEDIATE")
    try:
        version = db.execute("PRAGMA user_version").fetchone()[0]
        columns = {row["name"] for row in db.execute("PRAGMA table_info(report_runs)")}
        missing = {"pipeline_version", "upload_ids"} - columns
        if "pipeline_version" in missing:
            db.execute(
                "ALTER TABLE report_runs ADD COLUMN pipeline_version INTEGER NOT NULL DEFAULT 1"
            )
        if "upload_ids" in missing:
            db.execute(
                "ALTER TABLE report_runs ADD COLUMN upload_ids TEXT NOT NULL DEFAULT '{}'"
            )
        if version < 2:
            now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            db.execute(
                "UPDATE report_runs SET status='unavailable',stage='superseded',"
                "error='Legacy report run cancelled during pipeline migration.',"
                "payload=NULL,artifact_bytes=0,completed_at=? "
                "WHERE status IN ('queued','running') AND pipeline_version=1",
                (now,),
            )
            db.execute(
                "UPDATE analysis_jobs SET status='unavailable',"
                "error='Standalone analysis was retired during pipeline migration.',"
                "updated_at=?,completed_at=? "
                "WHERE status IN ('queued','fetching','extracting','translating','classifying')",
                (now, now),
            )
            db.execute("DELETE FROM company_assessments")
            db.execute("PRAGMA user_version=2")
        db.commit()
    except BaseException:
        db.rollback()
        db.close()
        raise
    return db


def chunk_text(tokenizer: Any, passage: str, max_tokens: int = 480) -> list[str]:
    try:
        encoded = tokenizer(passage, add_special_tokens=True, truncation=False, return_offsets_mapping=True)
        offsets = [offset for offset in encoded["offset_mapping"] if offset[1] > offset[0]]
    except (NotImplementedError, ValueError, TypeError, KeyError):
        return [passage[index:index + 500] for index in range(0, len(passage), 500)]
    if len(offsets) <= max_tokens:
        return [passage]
    output: list[str] = []
    start_token = 0
    cursor_char = 0
    while start_token < len(offsets):
        end_token = min(start_token + max_tokens, len(offsets))
        end_char = offsets[end_token - 1][1]
        part = passage[cursor_char:end_char]
        if part:
            output.append(part)
        cursor_char = end_char
        start_token = end_token
    if cursor_char < len(passage) and output:
        output[-1] += passage[cursor_char:]
    return output


def cleanup_report_uploads(db: sqlite3.Connection, report_id: str) -> None:
    rows = db.execute(
        "SELECT u.id FROM report_uploads u JOIN report_runs r ON r.id=u.run_id "
        "WHERE r.id=? AND r.status IN ('complete','partial','unavailable','failed')",
        (report_id,),
    ).fetchall()
    for (upload_id,) in rows:
        if not re.fullmatch(r"[0-9a-f-]{36}", upload_id):
            continue
        try:
            (UPLOAD_DIR / f"{upload_id}.upload").unlink(missing_ok=True)
        except OSError:
            continue
        db.execute("DELETE FROM report_uploads WHERE id=?", (upload_id,))
    if rows:
        db.commit()


def load_classifier():
    from transformers import AutoModelForSequenceClassification, AutoTokenizer
    local_only = os.environ.get("HF_HUB_OFFLINE", "0") == "1"
    revision = required_model_revision(FINBERT_ID)
    tokenizer = AutoTokenizer.from_pretrained(FINBERT_ID, cache_dir=MODEL_CACHE, local_files_only=local_only, revision=revision)
    classifier = AutoModelForSequenceClassification.from_pretrained(FINBERT_ID, cache_dir=MODEL_CACHE, local_files_only=local_only, revision=revision).eval()
    return tokenizer, classifier


def ensure_translation(torch: Any, translator: Any, tokenizer: Any) -> tuple[Any, Any]:
    if translator is not None:
        return translator, tokenizer
    from transformers import AutoModelForSeq2SeqLM, AutoTokenizer

    local_only = os.environ.get("HF_HUB_OFFLINE", "0") == "1"
    revision = required_model_revision(TRANSLATION_ID)
    tokenizer = AutoTokenizer.from_pretrained(TRANSLATION_ID, cache_dir=MODEL_CACHE, local_files_only=local_only, revision=revision)
    translator = AutoModelForSeq2SeqLM.from_pretrained(TRANSLATION_ID, cache_dir=MODEL_CACHE, local_files_only=local_only, revision=revision)
    translator.eval()
    return translator, tokenizer


def pinned_model_revision(model_id: str) -> str | None:
    try:
        revision = json.loads((MODEL_CACHE / "model-revisions.json").read_text(encoding="utf-8"))[model_id]
    except (OSError, KeyError, TypeError, ValueError):
        return None
    return revision if isinstance(revision, str) and re.fullmatch(r"[a-f0-9]{40}", revision) else None


def required_model_revision(model_id: str) -> str:
    revision = pinned_model_revision(model_id)
    if revision is None:
        raise RuntimeError(f"The pinned revision for {model_id} is missing or invalid.")
    return revision


def translate_text(torch: Any, tokenizer: Any, model: Any, text: str) -> str:
    output_limit = 512
    source = tokenizer(text, return_tensors="pt", truncation=False)
    if source["input_ids"].shape[-1] > 512:
        raise Unavailable("A German passage exceeded the translation token limit.")
    with torch.inference_mode():
        output = model.generate(**source, max_new_tokens=output_limit, num_beams=2)
    # Marian prepends a decoder start token and can force EOS at the generation limit.
    if output.shape[-1] > output_limit:
        raise Unavailable("A German translation exceeded the output limit.")
    translated = tokenizer.decode(output[0], skip_special_tokens=True)
    if not translated.strip():
        raise Unavailable("The German passage could not be translated.")
    return translated


def classify(torch: Any, tokenizer: Any, model: Any, text: str) -> dict[str, Any]:
    labels = ["positive", "negative", "neutral"]
    encoded = tokenizer(text, return_tensors="pt", truncation=False)
    if encoded["input_ids"].shape[-1] > 512:
        raise Unavailable("A sentiment passage exceeded the model token limit.")
    with torch.inference_mode():
        logits = model(**encoded).logits[0]
        scores = torch.softmax(logits, dim=-1).tolist()
    pairs = {labels[index]: round(float(scores[index]), 6) for index in range(min(len(scores), len(labels)))}
    return {"label": max(pairs, key=pairs.get), "scores": pairs}


def _check_deadline(deadline: float) -> None:
    if time.monotonic() >= deadline:
        raise TimeoutError("One-hour report deadline reached")


def _token_count(tokenizer: Any, text: str) -> int:
    encoded = tokenizer(text, add_special_tokens=False, truncation=False)
    input_ids = encoded["input_ids"]
    shape = getattr(input_ids, "shape", None)
    if shape:
        return int(shape[-1])
    if input_ids and isinstance(input_ids[0], (list, tuple)):
        return len(input_ids[0])
    return len(input_ids)


def _bounded_chunks(tokenizer: Any, text: str, max_tokens: int) -> list[str]:
    if _token_count(tokenizer, text) <= max_tokens:
        return [text]
    chunks = chunk_text(tokenizer, text, max_tokens)
    if "".join(chunks) != text:
        raise Unavailable("A filing excerpt could not be split without losing text.")
    output = []
    for chunk in chunks:
        if _token_count(tokenizer, chunk) <= max_tokens:
            output.append(chunk)
        elif len(chunk) > 1:
            middle = len(chunk) // 2
            output.extend(_bounded_chunks(tokenizer, chunk[:middle], max_tokens))
            output.extend(_bounded_chunks(tokenizer, chunk[middle:], max_tokens))
        else:
            raise Unavailable("A filing excerpt exceeds the local model token limit.")
    return output


def _valid_classification(result: Any) -> dict[str, float]:
    labels = ("positive", "negative", "neutral")
    if not isinstance(result, dict) or result.get("label") not in labels:
        raise ValueError("The sentiment model returned an invalid label.")
    scores = result.get("scores")
    if not isinstance(scores, dict) or set(scores) != set(labels):
        raise ValueError("The sentiment model returned incomplete probabilities.")
    probabilities = {}
    for label in labels:
        value = scores[label]
        if isinstance(value, bool) or not isinstance(value, numbers.Real):
            raise ValueError("The sentiment model returned invalid probabilities.")
        probability = float(value)
        if not math.isfinite(probability) or not 0 <= probability <= 1:
            raise ValueError("The sentiment model returned invalid probabilities.")
        probabilities[label] = probability
    if not math.isclose(sum(probabilities.values()), 1.0, rel_tol=1e-4, abs_tol=1e-4):
        raise ValueError("The sentiment model returned invalid probabilities.")
    if result["label"] != max(probabilities, key=probabilities.get):
        raise ValueError("The sentiment model label does not match its probabilities.")
    return probabilities


def prepare_report_excerpts(excerpts, filing_languages, progress, deadline):
    """Translate and classify selected excerpts, retaining their exact source keys."""
    required = {"filingId", "anchor", "start", "end", "text"}
    normalized = []
    keys = set()
    for excerpt in excerpts:
        if not isinstance(excerpt, dict) or not required <= excerpt.keys():
            raise ValueError("A report excerpt is incomplete.")
        filing_id, anchor = excerpt["filingId"], excerpt["anchor"]
        start, end, text = excerpt["start"], excerpt["end"], excerpt["text"]
        if (
            not isinstance(filing_id, str) or not filing_id
            or not isinstance(anchor, str) or not anchor
            or isinstance(start, bool) or not isinstance(start, int) or start < 0
            or isinstance(end, bool) or not isinstance(end, int) or end <= start
            or not isinstance(text, str) or not text.strip()
        ):
            raise ValueError("A report excerpt is incomplete.")
        language = filing_languages.get(filing_id)
        if language not in ("en", "de"):
            raise ValueError("A selected filing has no supported source language.")
        key = (filing_id, anchor, start, end)
        if key in keys:
            raise ValueError("Report excerpt keys must be unique.")
        keys.add(key)
        normalized.append((key, filing_id, text, language))
    if not normalized:
        return {}, {}

    _check_deadline(deadline)
    import torch

    torch.set_num_threads(4)
    try:
        torch.set_num_interop_threads(1)
    except RuntimeError:
        # PyTorch allows this only before its first parallel operation.
        pass
    if hasattr(torch.backends, "mkldnn"):
        torch.backends.mkldnn.enabled = True

    prepared = {}
    translation_revision = None
    translator = translator_tokenizer = None
    german_filings = dict.fromkeys(
        filing_id for _, filing_id, _, language in normalized if language == "de"
    )
    if german_filings:
        try:
            for filing_id in german_filings:
                _check_deadline(deadline)
                if progress:
                    progress("translating", filing_id)
                if translator is None:
                    translator, translator_tokenizer = ensure_translation(torch, None, None)
                    translation_revision = model_revision(translator, TRANSLATION_ID)
                for key, current_id, text, language in normalized:
                    if current_id != filing_id or language != "de":
                        continue
                    translated = []
                    for part in _bounded_chunks(translator_tokenizer, text, 448):
                        _check_deadline(deadline)
                        english_part = translate_text(
                            torch, translator_tokenizer, translator, part
                        )
                        if not isinstance(english_part, str) or not english_part.strip():
                            raise Unavailable("A German report excerpt could not be translated.")
                        translated.append(english_part.strip())
                    if not translated:
                        raise Unavailable("A German report excerpt could not be translated.")
                    prepared[key] = " ".join(translated)
        finally:
            translator = translator_tokenizer = None
            gc.collect()

    _check_deadline(deadline)
    classifier_tokenizer, classifier = load_classifier()
    classified = {}
    try:
        classifier_revision = model_revision(classifier, FINBERT_ID)
        notified = set()
        for key, filing_id, text, language in normalized:
            _check_deadline(deadline)
            if filing_id not in notified:
                if progress:
                    progress("classifying", filing_id)
                notified.add(filing_id)
            english = prepared[key] if language == "de" else None
            sentiment_text = english if english is not None else text
            totals = dict.fromkeys(("positive", "negative", "neutral"), 0.0)
            token_total = 0
            for part in _bounded_chunks(classifier_tokenizer, sentiment_text, 480):
                _check_deadline(deadline)
                weight = _token_count(classifier_tokenizer, part)
                if weight <= 0:
                    raise ValueError("A report excerpt contains no classifiable tokens.")
                probabilities = _valid_classification(
                    classify(torch, classifier_tokenizer, classifier, part)
                )
                for label, probability in probabilities.items():
                    totals[label] += probability * weight
                token_total += weight
            if token_total <= 0:
                raise ValueError("A report excerpt contains no classifiable tokens.")
            average = {
                label: float(value / token_total) for label, value in totals.items()
            }
            classified[key] = {
                "label": max(average, key=average.get),
                "probabilities": average,
                "english": english,
            }
            _check_deadline(deadline)
    finally:
        classifier = classifier_tokenizer = None
        gc.collect()

    return classified, {
        "model": FINBERT_ID,
        "finbertRevision": classifier_revision,
        "translationModel": TRANSLATION_ID if german_filings else None,
        "translationRevision": translation_revision,
    }


def model_revision(model: Any, model_id: str) -> str:
    revision = getattr(getattr(model, "config", None), "_commit_hash", None)
    return str(revision) if revision else required_model_revision(model_id)
