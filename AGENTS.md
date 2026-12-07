# Contributing to Zwicky

Zwicky is a bilingual filing reader with one manually started local report workflow; passage sentiment is an upstream annotation, not a separate workflow. Start with the [README](README.md); use the guides below as the source of truth for their areas.

## Before you change anything

1. Check `git status` and preserve existing work. Do not reset, overwrite, or delete changes you did not make.
2. Read the [design guide](docs/agents/DESIGN.md) and [Ponytail guide](docs/agents/PONYTAIL.md); follow both throughout the task.
3. Trace the affected flow, callers, stored data, tests, and documentation before editing. Make the smallest complete change and keep existing interfaces stable unless the task requires otherwise.
4. Re-read the design and Ponytail guides before committing.

## Where things live

| Path | Find |
| --- | --- |
| `src/server.js` | HTTPS server, request checks, home feed, and search routes |
| `src/rss.js` | Publisher feed collection and saved feed history |
| `src/company-search.js`, `src/company-store.js`, `src/company-pages.js` | Filing search, company catalog, report pages, and evidence delivery |
| `src/analysis-store.js`, `src/analysis-schema.sql` | Persistent company/report data and the single `report_runs` queue |
| `src/worker_scheduler.py`, `src/analysis_worker.py`, `src/report_worker.py` | Single scheduler and the unified retrieval, extraction, translation, sentiment-annotation, and report pipeline |
| `public/` | App pages, browser behavior, styles, and the source-evidence viewer |
| `test/` | Node.js and Python automated tests |
| `docs/` | Canonical product, architecture, operations, bias-method, and model-license documentation |
| `docs/agents/` | Contributor and interface-design guidance |
| `licenses/` | Third-party model terms and redistribution notices |
| `_layouts/`, `_includes/`, `assets/docs.css`, `_config.yml` | GitHub Pages/Jekyll documentation site |
| `compose.yaml`, `Dockerfile*`, `.env.example` | Container deployment |
| `.github/workflows/` | Test and image-release automation |
| `package.json`, `package-lock.json`, `requirements-worker.txt` | JavaScript and Python dependencies and commands |

Keep server code in `src/`, app UI in `public/`, and checks in `test/`. Edit the Markdown source directly for the documentation site; do not maintain a second website copy.

## Working rules

- Reuse existing helpers, patterns, and dependencies. Do not add dependencies, routes, state, hosted models, or external services without explicit authorization.
- Keep the product boundaries clear: search stores filing metadata and hands selected filings to the company page; only an explicit company-page run enqueues the unified workflow. Page visits and language changes do not enqueue work. Every selected source must retrieve, extract, translate when required, and classify successfully before Gemma starts; any upstream failure makes the whole run unavailable without a score or assessment. Sentiment annotations may inform Gemma’s candidate, reconciliation, and comparison context, but never its bias judgment or score input. Automated reports remain partial and may show a preliminary score limited to validated findings in reviewed material. Never imply analysis runs automatically or that results are investment advice. See [Architecture](docs/ARCHITECTURE.md) and the [bias method](docs/BIAS.md).
- Treat filing text and uploads as untrusted. Preserve request limits, source-host validation, same-origin checks, sanitization, CSP, and local-only inference. Read [Architecture](docs/ARCHITECTURE.md) before changing service or security boundaries.
- Update the relevant canonical guide when behavior, API, deployment, model, or license contracts change. Use [Operations](docs/OPERATIONS.md) for setup, release, recovery, and validation instructions.
- Add or update a small test for non-trivial behavior. Avoid unrelated cleanup; before deleting a file, check references and confirm it is genuinely unused.

## Checks

Use Node.js 22.13 or newer (CI uses Node 24) and Python 3.13:

```sh
npm ci
npm test
git diff --check
```

Run `docker compose config` when Compose files change. For UI changes, check English and German, retained inputs and selections, keyboard focus, reflow at 320px, populated and empty feeds, and PDF/HTML evidence navigation.

## Human-maintained records and local data

- Never edit, regenerate, or duplicate anything in `docs/agile/`; those project records are maintained by the team.
- Do not change `docs/user_tests/` or `docs/PORTFOLIO.md` unless the task explicitly authorizes changes to those records.
- Never commit `.env`, certificates, private keys, model files, databases, analysis artifacts, or editor/OS residue. Local secrets and runtime data belong in ignored locations such as `certs/` and `data/`.
