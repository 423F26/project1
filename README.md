# Zwicky

> Search public-company filings and explore locally generated, evidence-linked financial reviews.

[Open the web app](https://esof423.csit.help) · [Read the documentation](https://423f26.github.io/project1/)

[![Tests](https://github.com/423F26/project1/actions/workflows/tests.yml/badge.svg?branch=main)](https://github.com/423F26/project1/actions/workflows/tests.yml)
[![Latest release](https://img.shields.io/github/v/release/423F26/project1?display_name=tag&label=release)](https://github.com/423F26/project1/releases)
[![Documentation](https://img.shields.io/badge/docs-GitHub%20Pages-222222?logo=githubpages&logoColor=white)](https://423f26.github.io/project1/)
[![Container images](https://img.shields.io/badge/images-GHCR-2496ED?logo=docker&logoColor=white)](docs/OPERATIONS.md#documentation-and-releases)

![Editorial illustration of a financial filing page with one highlighted source passage connected to its excerpt; this is not an app screenshot.](assets/zwicky-evidence.svg)

## What you can do

- Follow recent updates from the SEC, BaFin, and the European Central Bank.
- Search SEC filings in the United States or publications in Germany’s official Unternehmensregister.
- Select filings in search, continue to their company page, and manually start one local report workflow. Sentiment is an upstream annotation in that workflow, not a separate analysis.
- Read reports in English or German and follow quoted evidence to the saved source document.

> **Important limits:** Automated reports are experimental and partial. When eligible, reports show a [preliminary bias score](docs/BIAS.md#score-design) for reviewed material only. Automated review may miss bias or misinterpret disclosures. Sentiment is not a measure of bias, accuracy, or investment quality. Zwicky is not investment advice.

The fictional GLSB example remains six static, offline, manually worked scores (**85, 52, 40, 73, 37, 60**); sentiment examples are illustrative, not measured. Its provenance is “Illustrative sentiment and manually prepared review of fictional filings; no models were run.”

Only an explicit run from a company page enqueues work; searching, opening a page, and changing language do not. For each English filing, the worker retrieves and extracts text before FinBERT classification. For each German filing, it retrieves and extracts text, translates locally with the pinned OPUS-MT model, then classifies with FinBERT. Every selected filing must pass these stages before Gemma starts; any upstream failure makes the whole run unavailable, with a diagnostic and no score or company assessment. FinBERT’s sentiment label and positive, negative, and neutral probabilities are included in Gemma’s candidate, reconciliation, and comparison context, but are never bias-judgment or score inputs.

Zwicky runs its analysis models locally; filing text is not sent to a hosted AI service. The app still retrieves public filings and feeds from their publishers. FinBERT, one included sentiment model, is licensed for non-commercial use only; see [Model notices](docs/MODEL-NOTICES.md) before deployment.

## Run locally

Install Node.js 24 LTS (the package minimum is 22.13), npm, Python 3.13, and OpenSSL:

```sh
npm ci
npm run dev
```

Open <https://localhost:8443> and accept the development certificate warning. The development server creates its own certificate and needs no `.env` file.

To enable the unified local workflow, provision the [pinned models and runtime](docs/OPERATIONS.md#run-locally), install the Python worker dependencies, and start one scheduler in a second terminal. It owns the single `report_runs` queue:

```sh
python3 -m pip install -r requirements-worker.txt
python3 src/worker_scheduler.py
```

The worker image supplies pinned FinBERT, OPUS-MT, Gemma 3 270M IT Q8_0, and `llama.cpp`; see [Operations](docs/OPERATIONS.md) and [Model notices](docs/MODEL-NOTICES.md). The Gemma model is gated and requires accepting its terms to build the image. Missing models are reported as unavailable—there is no hosted-model fallback.

## Project documentation

- [Using and operating Zwicky](docs/OPERATIONS.md) — search, local setup, deployment, backups, and release checks.
- [System architecture](docs/ARCHITECTURE.md) — services, data flow, security boundaries, and API routes.
- [Financial bias review method](docs/BIAS.md) — the review rules and score design, including current limits.
- [Model and software notices](docs/MODEL-NOTICES.md) — model provenance and distribution licenses.

## Project team

- [oogwaysprophecy732](https://github.com/oogwaysprophecy732)
- [chropic](https://github.com/chropic)

Group 1 · ESOF423 · Fall 2026 · Montana State University
