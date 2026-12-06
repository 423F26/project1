# System architecture

Zwicky separates the public web interface from local analysis workers. Searches and report creation are explicit user actions; visiting a page, collecting feeds, or changing language does not start a model.

## A request, end to end

```text
Browser → HTTPS web service → saved filing catalog
                         ↘ one local worker queue → local models
```

In the hosted deployment, Cloudflare Access and a Tunnel sit in front of the HTTPS service. Docker publishes the service only on `127.0.0.1:19283`; the analysis worker has no published port.

1. The home page collects eight fixed SEC, BaFin, and ECB feeds at startup and hourly. The feed shows items first discovered in the past 24 hours.
2. A person searches SEC filings or German Unternehmensregister publications. Search saves the returned metadata but does not download documents or run a model.
3. The person can select filings for local sentiment analysis, or open a company page and manually start a separate financial report.
4. The worker retrieves and extracts selected documents, validates report evidence, and saves the result and provenance in the analysis catalog.
5. A report links to its source evidence in the self-hosted PDF/HTML viewer. XML and text are displayed as escaped text.

Company pages show saved reports and report history alongside manual report setup. Their filing catalogs are local records of items Zwicky has encountered, not complete publisher archives.

## Service boundaries

| Component | Responsibility |
| --- | --- |
| `src/server.js` | HTTPS requests, security checks, home feed, search, and legacy sentiment API |
| `src/rss.js` | Eight fixed publisher feeds; saved feed history survives source failures |
| `src/company-search.js` | Bounded SEC and Unternehmensregister searches |
| `src/company-store.js` | Company and filing metadata, report creation, and cached comparison choices |
| `src/company-pages.js` | Company/report pages, JSON endpoints, and isolated source-document delivery |
| `src/analysis-store.js`, `src/analysis-schema.sql` | Persistent analysis catalog, queue, reports, and legacy sentiment jobs |
| `src/worker_scheduler.py` | Single queue owner, subprocess limits, deadlines, and restart recovery |
| `src/analysis_worker.py` | Document retrieval, uploads, German translation, and passage sentiment |
| `src/report_worker.py` | Local report generation, evidence validation, and artifact retention |
| `public/` | Bilingual search UI, company controls, styling, and evidence viewer |

The feed database and analysis database are separate. Feed rows key on source, upstream item ID, and document link, preserving an older link when a publisher reuses an ID; first-discovery time remains stable across repeat scrapes and duplicate feeds. German company identity uses the exact normalized registry description—Zwicky does not guess fuzzy matches. Publisher failures can fall back to matching saved company metadata.

The optional GLSB demo uses fictional company identities. Six static, evidence-linked reports are seeded without model execution; source hashes and quoted anchors are checked, but these checks do not independently validate financial conclusions or calibrate scores. Demo records never enter regulator catalogs or Recent Filings. They can be seeded into the app's analysis volume or into the separate demo deployment's dedicated volumes.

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
| `POST /api/analysis-jobs` | Queue selected-filing sentiment jobs |
| `GET /api/analysis-jobs` and `GET /analysis/{id}` | Sentiment status and result |
| `POST /api/report-runs` | Start a report from cached filings for one company |
| `GET /companies/{id}?report={reportId}` | Selected inline report, history, and manual setup using cached filings |
| `GET /reports/{id}` | Redirect to the selected report on its company page |
| `GET /documents/{filingId}` | Evidence viewer for a saved source document |
| `GET /documents/{filingId}/source` | Stored PDF or sanitized HTML/escaped text |

Home-feed date overrides are rejected. Search results, cached filings, and sentiment remain distinct from report findings; sentiment is never substituted for bias analysis.

## Reports and evidence

Report creation is manual. The user chooses a primary filing and may confirm a proposed prior filing or add context filings from the same company. Comparison is suggested only when saved form, date, and reporting-period metadata support it; Zwicky does not fetch publisher history to fill gaps.

For SEC Forms 3, 4, and 5 and their amendments, the report worker treats rendered and raw XML links for the same document and accession as one source. It prefers the SEC-rendered form and falls back to its matching raw XML if needed. The report quotes up to six disclosed transaction or holding rows per form without inferring issuer risks or period changes from insider activity. Publisher downloads retry temporary gateway errors and rate limits with bounded backoff. A publisher cooldown longer than 60 seconds ends retrieval for that filing.

The local Gemma 3 270M IT model helps build reports with three sections: **What changed**, **Bias review**, and **Financial risk profile**. It selects numbered excerpts; the worker restores their source text and anchors, then validates citations, units, periods, and calculated changes. Summaries show selected excerpts under bilingual labels, without model paraphrases that can change amounts or meaning. Reports are persisted and appear inline on the company page.

An unusable model response does not block later passages. The report discloses skipped requests, keeps validated summary entries when consolidation fails, and retains unreconciled findings as potential concerns. Validated comparisons are saved as they are produced. If an optional company assessment fails, the filing report still publishes.

**Current limit:** Automated reports stay partial because the model does not certify full-document review or table interpretation. The worker uses the [bias formula](BIAS.md#score-design) to publish preliminary scores for eligible reviewed material. It withholds scores for missing or rejected bias-review output. Except for the static fictional GLSB demo, no human-approved score is published. No company-wide score is published.

The separate sentiment worker uses local FinBERT for English passages and translates German passages locally before classification. Sentiment describes positive, negative, or neutral wording; it does not establish bias, support a claim, or qualify a report for a score.

## Data, security, and retention

- Models run locally. Filing text is not sent to a hosted model or external inference API. The app does contact fixed publishers to retrieve feeds and source documents.
- Source documents are untrusted input. HTML is sanitized and sandboxed; scripts and source-controlled network requests are blocked. PDF.js and its worker are served locally.
- TLS, exact host allowlists, same-origin write checks, bounded requests and uploads, and a default limit of 12,000 requests per 60-second window per socket address protect the web service. Compose exposes `RATE_LIMIT` for overrides. Keep the origin private behind Cloudflare Access. The long-running web and worker containers use unprivileged users, read-only root filesystems, and dropped capabilities; one-shot volume initialization runs as root only to set volume ownership.
- The analysis volume has a 25 GiB **application-level** quota. Old eligible artifacts may be pruned while active inputs are protected; catalog metadata remains. This is not a physical disk quota.
- Feed history persists separately in the `rss_data` volume. `docker compose down -v` deletes both named data volumes.

For deployment, backups, resource limits, and recovery, see [Operations](OPERATIONS.md). See [Model notices](MODEL-NOTICES.md) for pinned model revisions and licenses.
