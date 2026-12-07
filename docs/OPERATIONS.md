# Use and operate Zwicky

This guide covers the hosted app, local development, deployment, and data recovery. For system boundaries, see [Architecture](ARCHITECTURE.md).

## Use the app

### Find filings

- **Recent Filings** shows items first discovered in the rolling past 24 hours. SEC and BaFin entries show Published and, when available, Added times in U.S. Mountain time; ECB notices show their publisher and Published date. SEC entries are grouped by company. Filters and pagination use the same time window. Older saved feed items are retained but are not shown in the home feed.
- **Find company filings** searches U.S. SEC filings or publications in Germany’s official Unternehmensregister. Search saves returned metadata but does not download documents or enqueue work. It is a bounded publisher search, not a complete archive: up to five SEC companies with eight recent filings each, or up to 30 official-register results on the first page, with matching cached records also eligible to appear.
- Search results stay on the results page. Selecting filings hands them to the company page; only an explicit run there enqueues analysis. Searching, opening a page, and changing language never enqueue work.

### Run a report

Zwicky has one local report workflow and one `report_runs` queue:

1. Select filings in search and continue to the company page. The first selected filing remains primary and other selected filings remain context; search does not choose a comparison. Without an incoming selection, the page defaults to the latest eligible annual filing, falling back to interim, and may preselect an earlier same-form comparison when dates support it. Changing the primary may suggest an earlier comparison.
2. Explicitly start the run on the company page. For every English source, the worker retrieves and extracts before classifying with local FinBERT. For every German source, it retrieves and extracts, translates locally de→en with pinned OPUS-MT, then classifies with FinBERT.
3. Every selected source must pass retrieval, extraction, any required translation, and classification before Gemma starts. If any source fails an upstream stage, the entire run is unavailable with a diagnostic; Gemma does not run and no score or company assessment is saved.
4. FinBERT’s sentiment label and positive, negative, and neutral probabilities are included in Gemma’s actual candidate, reconciliation, and comparison context as annotations. They are never bias-judgment or score inputs. Sentiment is not a separate result or workflow.

Company pages show the latest saved report inline, with **Bias review** first, then sourced figures or the specialized ownership view for SEC Forms 3, 4, and 5 and amendments, followed by **Financial measures**. Filing coverage and limits appear in the adjacent filing-context card; source evidence expands inline. Report history and manual setup follow the open report. A new run leaves the displayed result in place until the reader opens the new result.

**Automated reports remain partial.** The worker does not certify full-document and table review. Eligible reports show a preliminary bias score for reviewed material only, with an accuracy disclaimer. Automatic review can miss bias or misinterpret disclosures. A successful run or an empty finding list does not prove neutrality or model quality. Reports are not investment advice. The preloaded GLSB demo displays six static manual reviews covering every section of the supplied short fictional documents, without external figure verification or score calibration.

The Bias review opens with the overall report-level score when eligible, or a clear unavailable notice and reason. A preliminary score applies only to reviewed material and is never a company-wide rating. The filing-context card shows selected documents, processed-passage coverage, and review limits; the measures section identifies areas without validated figures. See the [score formula and examples](BIAS.md#score-design).

### German document fallback

Some German register publications require a user to complete registration or a CAPTCHA. If a selected filing has an exact retrieval or extraction failure:

1. Open its linked register publication and download the original document yourself.
2. Expand **Upload German original** under that exact failure.
3. Choose PDF, HTML, XML, or TXT (up to 25 MiB), choose the document language, and confirm that it belongs to the publication.
4. Stage the upload, then explicitly retry the unavailable report run. Staging alone does not enqueue work; only the retry consumes the upload. It remains part of the same unified report workflow, not a separate sentiment job.

Unused uploads expire after 24 hours. The temporary staging copy is removed after processing; a successfully extracted original is retained in the source library under the normal quota and retention rules. Uploads do not add OCR. The report records the supplied filename and SHA-256; the publication match is not independently verified. A full 25 GiB application quota rejects new uploads. The upload may only replace the exact German source that failed retrieval or extraction.

## Run locally

Install Node.js 24 LTS (the package minimum is 22.13), npm, Python 3.13, and OpenSSL:

```sh
npm ci
npm run dev
```

Open <https://localhost:8443> and accept the self-signed development certificate. The app listens on loopback, watches loaded JavaScript files, and needs no `.env`. It stores development feed history in `data/rss.sqlite` and its generated certificate under ignored `certs/dev/`. Deleting the database erases local feed history.

To run the unified workflow directly, prepare the pinned local models and install the Python dependencies. The [Docker worker image](#deploy-with-docker-compose) already contains the models and runtime. For a direct run, point `MODEL_CACHE` at the Hugging Face cache that contains FinBERT, OPUS-MT, and `model-revisions.json` mapping their repository IDs to the exact commits in [Model notices](MODEL-NOTICES.md). Set `REPORT_MODEL_PATH` to the pinned Q8_0 GGUF (with its adjacent `SHA256SUMS` manifest), and `LLAMA_SERVER` to the pinned `llama-server` executable. Set `HF_HUB_OFFLINE=1` to use only cached model files.

From the repository root, start **one** scheduler in another terminal:

```sh
python3 -m pip install -r requirements-worker.txt
python3 src/worker_scheduler.py
```

The scheduler and web app must use the same analysis directory (`data/analysis` in development). Missing models cause an unavailable result; there is no hosted inference fallback.

## Deploy with Docker Compose

**Version 2 report pipeline cutover:** Stop the old services and back up both `rss_data` and `analysis_data` using [Back up and restore](#back-up-and-restore) before the first start with the new pipeline. The one-time analysis migration cancels unfinished v1 report and sentiment jobs, removes stale company assessments, and excludes old automated reports from v2 report history. Completed legacy sentiment results remain readable, and saved originals may be reused as input. The static GLSB reports upgrade in place. Never run an old image against migrated volumes.

1. Install Docker Compose. Copy `.env.example` to `.env`, set `ALLOWED_HOSTS` to the public hostname, and set `IMAGE_TAG` to a version such as `v0.2.3`. `latest` follows the newest stable version tag and is mutable.
2. Place the deployment certificate and matching key at `certs/tls.crt` and `certs/tls.key`. Use a certificate that covers the public hostname.
3. Pull and start the services:

   ```sh
   docker compose pull
   docker compose up -d
   docker compose ps -a
   docker compose logs --tail=50 plaintext
   ```

   The first v2 start performs the analysis migration. Verify that the scheduler starts and the company page shows no v1 result or assessment as a v2 result.

4. Put Cloudflare Access and a Tunnel in front of `https://127.0.0.1:19283`. Configure the origin name and `httpHostHeader` to match the certificate. Keep TLS verification enabled and keep the origin private; Access cannot protect an independently reachable origin. See [Cloudflare origin settings](https://developers.cloudflare.com/tunnel/reference/origin-parameters/).

Compose publishes only on loopback. The web container runs as an unprivileged user with a read-only root filesystem, dropped capabilities, 0.25 CPU, 128 MiB memory, and 32 processes. The separate worker has no published port and is limited to 4 CPU, 8 GiB memory, and 64 processes. Keep Rocket Loader from altering the inline app script; do not weaken the content security policy to admit injected scripts.

The worker image downloads models and builds the local report runtime during image creation. Build disk use is much larger than the quantized runtime model. The running worker is configured offline for inference, but it still retrieves the selected public documents. See [Model notices](MODEL-NOTICES.md) for pinned revisions and licenses.

The worker has 4 CPU, 8 GiB memory, 64 processes, and a 256 MiB `/tmp`; the web service has 0.25 CPU, 128 MiB memory, and 32 processes. A run accepts up to 40 distinct filings. Each downloaded/uploaded document is limited to 25 MiB and extracted text to 2 million characters. The report model uses a 16,384-token context, caps a response at 4,096 tokens, limits each completion to 240 seconds, and limits a report payload to 4 MiB. One report has a one-hour active-processing deadline; queue wait is separate. These are hard application/runtime limits, not quality guarantees.

For an interrupted report, run `docker compose logs --timestamps --tail=100 analysis-worker` and check the saved report error. Unexpected report-worker failures include a traceback in worker logs; the saved UI error shows the processing stage and exception type rather than private exception details. Filing text and model responses are not intentionally logged.

The Gemma source repository is gated. Before publishing worker images, accept the Gemma terms on Hugging Face and add a read-scoped Hugging Face token as the GitHub Actions repository secret `HF_TOKEN`. The release workflow passes it to BuildKit as a temporary secret; it is not baked into the image. Without this secret, the image workflow stops before publishing either image.

### Configuration

`.env` supplies Compose substitutions; the application does not read it directly.

| Setting | Purpose |
| --- | --- |
| `ALLOWED_HOSTS` | Required, comma-separated exact hostnames; no scheme or port |
| `IMAGE_TAG` | Image release tag; defaults to mutable `latest` |
| `TLS_KEY_PATH`, `TLS_CERT_PATH` | Required by a direct production start; Compose sets the container paths |
| `PORT` | Direct start defaults to `8443`; Compose uses `19283` |
| `RATE_LIMIT` | Defaults to 12,000 requests per 60-second window per socket source address; Compose passes this setting to the app |
| `RSS_DB_PATH` | Feed database path; Compose uses `/data/rss.sqlite` |
| `ANALYSIS_DATA_DIR` | Unified report queue and analysis data directory; Compose sets `/analysis` |

The direct server binds to `0.0.0.0`; development binds to loopback. Forwarded IP headers are ignored, so clients behind one tunnel may share a rate limit. Never commit `.env`, certificates, private keys, models, or runtime data.

### Preloaded example company

GLSB Productions is fictional and is automatically added to the analysis volume at startup. Search for it in either market to see six static bilingual reports and their source documents. They are not regulator filings and do not appear in Recent Filings. Loading them does not run a model. The manually worked scores are **85, 52, 40, 73, 37, and 60**; their exact provenance is “Illustrative sentiment and manually prepared review of fictional filings; no models were run.” Sentiment coverage and example probabilities are illustrative, not measured. Do not claim model revisions or confidence for this static demo. Source hashes and evidence quotes are checked during initial load; scores are not externally verified or calibrated. Quota-pruned reports remain unavailable.

### Storage and retention

`rss_data` stores feed history. `analysis_data` stores the company catalog, the single `report_runs` queue, reports, source documents, evidence anchors, sentiment annotations, and staged uploads. The 25 GiB application quota can prune eligible old report payloads and unprotected originals; active work is protected and catalog metadata remains. A Docker named volume has no hard physical size limit—use a host filesystem or volume quota if one is required.

`docker compose down` preserves both volumes. **`docker compose down -v` deletes both.** Keep off-host backups of both before changing hosts or storage.

## Back up and restore

Back up only when no worker is writing to the databases. Use a private, off-host directory. Replace the sample directory in `BACKUP_DIR` with an existing location. These commands stop the app and worker and restart them on exit:

```sh
set -eu
umask 077
BACKUP_DIR=$(mktemp -d /path/to/private/off-host/zwicky-backup.XXXXXX)
docker compose stop plaintext analysis-worker
trap 'docker compose up -d plaintext analysis-worker || true' EXIT
docker compose run --rm --no-deps --entrypoint tar plaintext -czf - -C /analysis . > "$BACKUP_DIR/analysis-data.tar.gz"
docker compose run --rm --no-deps --entrypoint tar plaintext -czf - -C /data . > "$BACKUP_DIR/rss-data.tar.gz"
(cd "$BACKUP_DIR" && sha256sum analysis-data.tar.gz rss-data.tar.gz > SHA256SUMS)
docker compose up -d plaintext analysis-worker
trap - EXIT
echo "$BACKUP_DIR"
```

For recovery, verify the checksums and restore to a **new Compose project** so the original volumes remain available for rollback. Run from the directory containing `compose.yaml`; set `BACKUP_DIR` to the selected backup directory:

```sh
set -eu
(cd "$BACKUP_DIR" && sha256sum -c SHA256SUMS)
RECOVERY_PROJECT="zwicky-recovery-$(date -u +%Y%m%d%H%M%S)"
EXISTING_VOLUMES=$(docker volume ls --filter "name=$RECOVERY_PROJECT" --format '{{.Name}}')
test -z "$EXISTING_VOLUMES"
docker compose -p "$RECOVERY_PROJECT" run --rm --no-deps --user 0:0 --entrypoint tar plaintext -xzpf - -C /analysis < "$BACKUP_DIR/analysis-data.tar.gz"
docker compose -p "$RECOVERY_PROJECT" run --rm --no-deps --user 0:0 --entrypoint tar plaintext -xzpf - -C /data < "$BACKUP_DIR/rss-data.tar.gz"
docker compose -p "$RECOVERY_PROJECT" up -d --no-build
echo "$RECOVERY_PROJECT"
```

Keep using `-p "$RECOVERY_PROJECT"` for recovery checks. For rollback to v1, restore both pre-cutover volume backups in a separate Compose project and use matched v1 images; this discards v2 writes made after that backup. Verify report and document links before retiring the original project. This procedure has not been exercised against the deployment host.

## Documentation and releases

The [documentation site](https://423f26.github.io/project1/) is built from Markdown in the repository root by Jekyll on pushes to `main`. Check the **pages build and deployment** workflow in GitHub Actions if the site does not update. The web app and documentation site are separate; the site is English-only.

Run the checks before publishing:

```sh
npm test
git diff --check
docker compose config
```

Automated tests check code behavior; they do not establish financial-review accuracy, model quality, or deployment performance.
For UI changes, also check English and German, retained selections, keyboard focus, 320px reflow, populated and empty feeds, and PDF/HTML evidence navigation.

Every push to `main` runs tests and publishes app and worker images tagged with the commit SHA. After both builds succeed, the workflow creates the next patch tag (for example, `v0.2.4`), publishes both images with that tag, and creates a GitHub Release. A run for the current `main` tip also updates both `latest` image tags and the latest GitHub Release. Release runs queue to avoid overlapping tag updates. No manual tag push is needed.

The images are:

- `ghcr.io/423f26/project1-app`
- `ghcr.io/423f26/project1-analysis-worker`

For unauthenticated deployment, make both GitHub Container Registry packages public. Otherwise authenticate the deployment host to GHCR.

## Validation still required

The deployment host and target hardware remain the acceptance environment. Before describing reports as reliable or enabling scores, maintainers must:

- Review representative English and German filings, including conflicting periods, incomplete pages, tables, unsupported claims, and adversarial source text.
- Measure citation validity, coverage detection, translation and explanation quality, memory, latency, and recovery under the configured 4 CPU / 8 GiB worker limits.
- Evaluate preliminary scores against reviewed examples in both languages and test complete-document coverage.

### Benchmark automated reports

The benchmark writes reports and refreshes company data. **Never run it against the live analysis volume.** Use a disposable copy of `analysis_data`, stop the scheduler for that copy, and run it in a worker container with that copy mounted at `/analysis`, for example:

```sh
python src/benchmark_reports.py --disposable --primary PRIMARY_ID --output /analysis/benchmark-one-filing.json
python src/benchmark_reports.py --disposable --primary PRIMARY_ID --prior PRIOR_ID --output /analysis/benchmark-comparison.json
```

Choose a new output filename each run. A partial report is not a quality pass.
