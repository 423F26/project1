# Use and operate Zwicky

This guide covers the hosted app, local development, deployment, and data recovery. For system boundaries, see [Architecture](ARCHITECTURE.md).

## Use the app

### Find filings

- **Recent Filings** shows items first discovered in the rolling past 24 hours, with Published and Added times displayed in U.S. Mountain time. SEC entries are grouped by company; BaFin and ECB notices keep their publisher titles. Filters and pagination use the same time window. Older saved feed items are retained but are not shown in the home feed.
- **Find company filings** searches U.S. SEC filings or publications in Germany’s official Unternehmensregister. Search saves returned metadata but does not download documents or run analysis. It is a bounded publisher search, not a complete archive: up to five SEC companies with eight recent filings each, or 30 German results on the first page.
- Search results stay on the results page. Expand a company to inspect and select filings. A company-name link opens its saved page for manual report setup.

### Choose an analysis

Zwicky has two separate workflows:

1. **Analyze selected** runs local passage-level sentiment. English uses FinBERT; German passages are translated locally first. The result reports positive, negative, or neutral sentiment. It is not a bias review, fact check, or score.
2. **Run report manually** on a company page starts a financial report from cached filings. Choose a primary filing and confirm, replace, or omit a suggested earlier filing. A suggestion appears only when saved filing and period details support comparison. The run retrieves selected documents and may take up to an hour of active processing; queue waiting is separate.

Reports contain **What changed**, **Bias review**, and **Financial risk profile**, with linked source evidence. The company page opens its latest saved result by default and lists report history below it. A new run leaves the displayed result in place until the reader opens the new result. Where cached metadata supports it, report setup preselects a recent annual or interim filing and an earlier comparable filing.

**Automated reports remain partial.** The worker does not certify full-document and table review. Eligible reports show a preliminary bias score for reviewed material only, with an accuracy disclaimer. Automatic review can miss bias or misinterpret disclosures. A successful run or an empty finding list does not prove neutrality or model quality. Reports are not investment advice. The optional GLSB demo is separate: it displays six static manual reviews covering every section of the supplied short fictional documents, without external figure verification or score calibration.

The report page shows which documents were retrieved, how many available passages were processed, why a score is withheld, and which financial risk indicators lack validated evidence. The score explanation links to the [formula and examples](BIAS.md#score-design).

### German document fallback

Some German register publications require a user to complete registration or a CAPTCHA. If a selected filing cannot be retrieved:

1. Open its linked register publication and download the original document yourself.
2. Expand **Upload downloaded original** under the error.
3. Choose PDF, HTML, XML, or TXT (up to 25 MiB), choose the document language, and confirm that it belongs to the publication.
4. Select **Upload and analyze**. The separate job preserves the original job and reports its result in the same area.

Uploads are staged for processing and removed afterward. They do not add OCR. The upload records the supplied filename and SHA-256; the publication match is not independently verified. A full 25 GiB application quota rejects new uploads.

## Run locally

Install Node.js 24 LTS (the package minimum is 22.13), npm, Python 3.13, and OpenSSL:

```sh
npm ci
npm run dev
```

Open <https://localhost:8443> and accept the self-signed development certificate. The app listens on loopback, watches loaded JavaScript files, and needs no `.env`. It stores development feed history in `data/rss.sqlite` and its generated certificate under ignored `certs/dev/`. Deleting the database erases local feed history.

To enable the local worker, install dependencies and run **one** scheduler in another terminal:

```sh
python3 -m pip install -r requirements-worker.txt
python3 src/worker_scheduler.py
```

Do not start a separate sentiment worker beside the scheduler. Report generation additionally needs the pinned Gemma 3 270M IT GGUF and `llama.cpp` binary through `REPORT_MODEL_PATH` and `LLAMA_SERVER`. A missing model is reported as unavailable; there is no API fallback. The Docker worker image supplies the models and runtime.

## Deploy with Docker Compose

This release changes the RSS identity key so a reused publisher item ID with a new document link preserves the old feed record. Back up `rss_data` before the first start after updating. The previous app image cannot open the migrated schema: to roll back, stop the app, restore the pre-migration RSS backup into the existing volume, then start the old image. This loses feed data collected since the backup. Never run the previous image directly against the migrated volume.

1. Install Docker Compose. Copy `.env.example` to `.env`, set `ALLOWED_HOSTS` to the public hostname, and set `IMAGE_TAG` to a version such as `v0.2.3`. `latest` follows the newest stable version tag and is mutable.
2. Place the deployment certificate and matching key at `certs/tls.crt` and `certs/tls.key`. Use a certificate that covers the public hostname.
3. Pull and start the services:

   ```sh
   docker compose pull
   docker compose up -d
   docker compose ps -a
   docker compose logs --tail=50 plaintext
   ```

4. Put Cloudflare Access and a Tunnel in front of `https://127.0.0.1:19283`. Configure the origin name and `httpHostHeader` to match the certificate. Keep TLS verification enabled and keep the origin private; Access cannot protect an independently reachable origin. See [Cloudflare origin settings](https://developers.cloudflare.com/tunnel/reference/origin-parameters/).

Compose publishes only on loopback. The web container runs as an unprivileged user with a read-only root filesystem, dropped capabilities, 0.25 CPU, 128 MiB memory, and 32 processes. The separate worker has no published port and is limited to 4 CPU, 8 GiB memory, and 64 processes. Keep Rocket Loader from altering the inline app script; do not weaken the content security policy to admit injected scripts.

The worker image downloads models and builds the local report runtime during image creation. Build disk use is much larger than the quantized runtime model. The running worker is configured offline for inference, but it still retrieves the selected public documents. See [Model notices](MODEL-NOTICES.md) for pinned revisions and licenses.

The report model uses a 16,384-token context and caps each response at 4,096 tokens. Filing review responses are constrained to the requested fields, and source quotes are validated before saving.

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
| `ANALYSIS_DATA_DIR` | Shared report and sentiment data directory; Compose sets `/analysis` |

The direct server binds to `0.0.0.0`; development binds to loopback. Forwarded IP headers are ignored, so clients behind one tunnel may share a rate limit. Never commit `.env`, certificates, private keys, models, or runtime data.

### GLSB demo deployment

The GLSB company and documents are fictional and are kept out of regulator catalogs and Recent Filings. To add them to an existing deployment, run `node /app/demo/seed.js` in the app container after updating its image. This writes to that deployment's analysis volume; search for GLSB Productions to open the reports.

Alternatively, the demo Compose file uses loopback port `19284` and dedicated named volumes (`glsb_demo_rss_data`, `glsb_demo_analysis_data`), separate from production. Set a dedicated hostname and matching TLS certificate, create an uncommitted `.env.demo` from `.env.example`, and run:

```sh
docker compose --env-file .env.demo -f compose.demo.yaml up -d --build
docker compose --env-file .env.demo -f compose.demo.yaml run --rm --no-deps demo-seed
```

The seed is idempotent and refuses conflicting artifacts. It checks pinned hashes for the reviewed source documents, validates evidence quotes, and stores six static bilingual reports from `demo/reports.json` without running a model or queuing analysis. Fictional demo filings cannot be submitted for a new report; real filings still support manual local analysis. Editing a source requires a new manual review and updated hash. Annual reports compare to the prior annual report; interim reports do not compare six-month flows with full-year flows. The preliminary 100 scores mean no qualifying issue was identified in these reviewed fictional documents; they do not establish neutrality, external accuracy, or score calibration. Quota-pruned reports remain unavailable after reseeding. `docker compose ... down` retains demo data; `down -v` erases it.

### Storage and retention

`rss_data` stores feed history. `analysis_data` stores the company catalog, sentiment jobs, reports, source documents, evidence anchors, and staged uploads. The 25 GiB application quota can prune eligible old report payloads and unprotected originals; active work is protected and catalog metadata remains. A Docker named volume has no hard physical size limit—use a host filesystem or volume quota if one is required.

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

Keep using `-p "$RECOVERY_PROJECT"` for recovery checks. Verify report, sentiment, and document links before retiring the original project. This procedure has not been exercised against the deployment host.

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
