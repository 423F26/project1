# System architecture

Zwicky separates the public web interface from local inference. Search stores filing metadata and hands selected filings to the company page; only an explicit company-page run enqueues work. Page visits, feed collection, and language changes do not enqueue work. One local scheduler owns the single `report_runs` queue; there is no standalone sentiment write, queue, worker, or `--once` mode.

## A request, end to end

```text
Browser → HTTPS web service → saved filing catalog → company page
                                                   ↘ report_runs → local scheduler
                                                     retrieval/extraction → translation if German
                                                     → FinBERT annotations → Gemma
```

In the hosted deployment, Cloudflare Access and a Tunnel sit in front of the HTTPS service. Docker publishes the service only on `127.0.0.1:19283`; the analysis worker has no published port.

1. The home page collects eight fixed SEC, BaFin, and ECB feeds at startup and hourly. The feed shows items first discovered in the past 24 hours.
2. A person searches SEC filings or German Unternehmensregister publications. Search saves metadata only; it neither downloads documents nor enqueues work. Selecting filings hands them to the company page.
3. An explicit run on the company page creates one `report_runs` job for the selected filing set.
4. For each English filing, the worker retrieves and extracts text, then classifies it with FinBERT. For each German filing, it retrieves and extracts text, translates locally de→en with OPUS-MT, then classifies it with FinBERT.
5. Every selected source must complete retrieval, extraction, any required translation, and classification before Gemma starts. Any upstream failure aborts the whole run as unavailable with a diagnostic; Gemma is not called and no score or company assessment is saved.
6. FinBERT’s sentiment label and positive, negative, and neutral probabilities are included in Gemma’s actual candidate, reconciliation, and comparison context as annotations. They are never bias-judgment or score inputs. The report and evidence are saved in the analysis catalog.
7. A report links to its exact saved source in the self-hosted PDF/HTML viewer. XML and text are displayed as escaped text.

Company pages show saved reports and report history alongside manual report setup. Their filing catalogs are local records of items Zwicky has encountered, not complete publisher archives.

## Service boundaries

| Component | Responsibility |
| --- | --- |
| `src/server.js` | HTTPS requests, security checks, home feed, and search |
| `src/rss.js` | Eight fixed publisher feeds; saved feed history survives source failures |
| `src/company-search.js` | Bounded SEC and Unternehmensregister searches |
| `src/company-store.js` | Company and filing metadata, report creation, and cached comparison choices |
| `src/company-pages.js` | Company/report pages, JSON endpoints, and isolated source-document delivery |
| `src/analysis-store.js`, `src/analysis-schema.sql` | Persistent analysis catalog, the single `report_runs` queue, reports, and artifacts |
| `src/worker_scheduler.py` | Queue ownership, subprocess limits, deadlines, and restart recovery |
| `src/analysis_worker.py`, `src/report_worker.py` | Upstream retrieval/extraction/translation/classification gate and local report generation |
| `public/` | Bilingual search UI, company controls, styling, and evidence viewer |

The feed database and analysis database are separate. Feed rows key on source, upstream item ID, and document link, preserving an older link when a publisher reuses an ID; first-discovery time remains stable across repeat scrapes and duplicate feeds. German company identity uses the exact normalized registry description—Zwicky does not guess fuzzy matches. Publisher failures can fall back to matching saved company metadata.

GLSB is fictional and preloaded in both markets as six static, offline, manually prepared reviews with scores **85, 52, 40, 73, 37, and 60**. No models were run. Its exact provenance is “Illustrative sentiment and manually prepared review of fictional filings; no models were run.” Sentiment examples and coverage are illustrative, not measured; they make no model-revision or confidence claims. Source hashes and quoted anchors are checked, but this does not independently validate financial conclusions or calibrate scores. These records never enter regulator catalogs or Recent Filings.

## Repository layout

| Path | Contents |
| --- | --- |
| `src/` | Server, storage, search, and worker code |
| `public/` | Browser interface and evidence viewer |
| `test/` | Node.js and Python checks |
| `docs/` | Product, architecture, operations, and model guides |
| `docs/agents/` | Internal design and contributor guidance |
| `docs/agile/`, `docs/user_tests/` | Human-maintained project records |
| `_includes/`, `_layouts/`, `assets/` | Jekyll documentation-site components |
| `.github/workflows/` | Test and image-release automation |

Container definitions, package manifests, and Jekyll configuration stay at the repository root because Docker, npm, and GitHub Pages discover them there. The application, interface, tests, and documentation are already grouped by purpose; moving those files would add path changes without improving the working layout.

## Main request routes

| Route | Purpose |
| --- | --- |
| `GET /` | Recent feed and search interface |
| `GET /api/filings` | Filtered, paginated rolling 24-hour feed |
| `GET /api/company-filings` | Bounded search by market, company, type, and year |
| `POST /api/report-runs` | Start one unified run from selected cached filings for one company |
| `POST /api/report-runs/{id}/upload` | Stage an original for the exact German filing that failed retrieval or extraction |
| `GET /api/report-runs/{id}` | Unified run status and result |
| `GET /companies/{id}?report={reportId}` | Selected inline report, history, and manual setup using cached filings |
| `GET /reports/{id}` | Redirect to the selected report on its company page |
| `GET /documents/{filingId}` | Evidence viewer for a saved source document |
| `GET /documents/{filingId}/source` | Stored PDF or sanitized HTML/escaped text |
| `GET /api/analysis-jobs`, `GET /api/analysis-jobs/{id}`, `GET /analysis/{id}` | Read-only legacy sentiment history and results; retired write endpoints return HTTP 410 |

Home-feed date overrides are rejected. Search and page/language navigation never enqueue work. A sentiment failure is an upstream run failure, not a separate sentiment result; sentiment annotations are never substituted for report findings or scores.

## Reports and evidence

Report creation is manual. The user chooses a primary filing and may confirm a proposed prior filing or add context filings from the same company. Comparison is suggested only when saved form, date, and reporting-period metadata support it; Zwicky does not fetch publisher history to fill gaps.

For SEC Forms 3, 4, and 5 and their amendments, the report worker treats rendered and raw XML links for the same document and accession as one source. It prefers the SEC-rendered form and falls back to its matching raw XML if needed. The report quotes up to six disclosed transaction or holding rows per form without inferring issuer risks or period changes from insider activity. Publisher downloads retry temporary gateway errors and rate limits with bounded backoff. A publisher cooldown longer than 60 seconds ends retrieval for that filing.

The local Gemma 3 270M IT model helps build reports with bias findings, sourced figures or ownership disclosures, and financial risk measures. It selects numbered excerpts; the worker restores their source text and anchors, then validates citations, units, periods, and calculated changes. Sentiment annotations and all three probabilities are part of actual candidate-generation, reconciliation, and comparison context, but not the bias judge or score input. Summaries show selected excerpts under bilingual labels, without model paraphrases that can change amounts or meaning. Reports are persisted and appear inline on the company page, with bias review first.

An unusable model response does not block later passages. The report discloses skipped requests, keeps validated summary entries when consolidation fails, and retains unreconciled findings as potential concerns. Validated comparisons are saved as they are produced. If an optional company assessment fails, the filing report still publishes.

**Current limit:** Automated reports stay partial because the model does not certify full-document review or table interpretation. The worker uses the [bias formula](BIAS.md#score-design) to publish preliminary scores for eligible reviewed material. It withholds scores for missing or rejected bias-review output. An upstream failure for any selected source makes the whole run unavailable before Gemma; it produces no report score or company assessment. Except for the static fictional GLSB demo, no human-approved score is published. No company-wide score is published.

Sentiment describes positive, negative, or neutral wording; it does not establish bias, support a claim, or qualify a report for a score. English follows fetch → extract → FinBERT; German follows fetch → extract → pinned local OPUS-MT de→en → FinBERT. A German upload is staged only against the exact retrieval or extraction failure, and only an explicit retry consumes it.

Each report filing records `source.language` and `source.sha256`, plus `sentiment.coverage` (`total`, `positive`, `negative`, and `neutral`) and `sentiment.examples`. Each example contains a label, all three class probabilities, and evidence (`filingId`, `anchor`, `quote`, `reference`, and `period`); there is at most one example per label. `english` is present only for German-source examples. Before an evidence link renders a requested anchor, the viewer checks the report hash against both the library document’s stored provenance hash and the bytes being served, and checks that the anchor belongs to the report’s recorded source language. A missing or mismatched hash returns unavailable/404 rather than resolving the old report link against a different source. Read-only legacy document links remain available only when no report evidence claim is being resolved.

## Data, security, and retention

- Models run locally. Filing text is not sent to a hosted model or external inference API. The app does contact fixed publishers to retrieve feeds and source documents.
- Source documents are untrusted input. HTML is sanitized and sandboxed; scripts and source-controlled network requests are blocked. PDF.js and its worker are served locally.
- TLS, exact host allowlists, same-origin write checks, bounded requests and uploads, and a default limit of 12,000 requests per 60-second window per socket address protect the web service. Compose exposes `RATE_LIMIT` for overrides. Keep the origin private behind Cloudflare Access. The long-running web and worker containers use unprivileged users, read-only root filesystems, and dropped capabilities; one-shot volume initialization runs as root only to set volume ownership.
- The analysis volume has a 25 GiB **application-level** quota. Old eligible artifacts may be pruned while active inputs are protected; catalog metadata remains. This is not a physical disk quota.
- Feed history persists separately in the `rss_data` volume. `docker compose down -v` deletes both named data volumes.

For deployment, backups, resource limits, and recovery, see [Operations](OPERATIONS.md). See [Model notices](MODEL-NOTICES.md) for pinned model revisions and licenses.
