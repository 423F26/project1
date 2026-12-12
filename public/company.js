const primary = document.getElementById('primary');
const prior = document.getElementById('prior');
const status = document.getElementById('status');
const comparisonStatus = document.getElementById('comparison-status');
const resultLink = document.getElementById('new-report-link');
const runButton = document.getElementById('run');
const de = pageData.lang === 'de';

const reportStageProgress = {
  queued: 2,
  starting: 5,
  retrieving: 15,
  fetching: 15,
  extracting: 28,
  translating: 42,
  classifying: 52,
  reviewing: 66,
  summarizing: 78,
  reconciling: 87,
  comparing: 92,
  'company-assessment': 97,
  finished: 100,
};
let activeReportStage = 'starting';

function showLoading(message, stage = activeReportStage) {
  activeReportStage = stage || activeReportStage;
  const progress = reportStageProgress[activeReportStage] ?? 5;
  let bar = status.querySelector('.loading-bar');
  let fill = bar?.querySelector('.loading-bar-fill');
  let label = status.querySelector('.loading-label');
  if (!bar) {
    bar = document.createElement('span');
    bar.className = 'loading-bar';
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-label', de ? 'Berichtsfortschritt' : 'Report progress');
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', '100');
    fill = document.createElement('span');
    fill.className = 'loading-bar-fill';
    bar.append(fill);
    label = document.createElement('span');
    label.className = 'loading-label';
    status.replaceChildren(bar, label);
  }
  bar.setAttribute('aria-valuenow', String(progress));
  fill.style.width = `${progress}%`;
  label.textContent = `${message} ${progress}%`;
  status.classList.add('is-loading');
}

function collectSelection() {
  return {
    primaryId: primary.value,
    priorId: prior.value,
    additionalIds: [...document.querySelectorAll('[name="context"]:checked')].map((input) => input.value),
  };
}

function reportPageUrl(id, selection = collectSelection()) {
  const target = new URL(location.href);
  target.searchParams.set('report', id);
  target.searchParams.set('lang', pageData.lang);
  target.searchParams.set('state', JSON.stringify(selection));
  if (id !== pageData.reportId) target.hash = '';
  return target;
}

for (const link of document.querySelectorAll('[data-keep-selection]')) {
  link.addEventListener('click', () => {
    const target = new URL(link.href, location.href);
    target.searchParams.set('state', JSON.stringify(collectSelection()));
    link.href = target.pathname + target.search;
  });
}

let suggestionRequest = 0;
const priorOptions = [...prior.options].slice(1);
function updatePriorOptions() {
  const primaryOption = primary.selectedOptions[0];
  const primaryDate = (primaryOption?.dataset.filedAt || '').slice(0, 10);
  const selectedPrior = prior.value;
  const earlierOptions = priorOptions.filter(
    (option) => {
      const filedDate = (option.dataset.filedAt || '').slice(0, 10);
      return primaryDate && filedDate && filedDate < primaryDate &&
        option.dataset.formType === primaryOption.dataset.formType &&
        option.dataset.reportDate && primaryOption.dataset.reportDate &&
        option.dataset.reportDate < primaryOption.dataset.reportDate;
    },
  );
  prior.replaceChildren(prior.options[0], ...earlierOptions);
  prior.disabled = !primary.value;
  prior.value = earlierOptions.some((option) => option.value === selectedPrior)
    ? selectedPrior
    : '';
}
function updateContextOptions() {
  for (const input of document.querySelectorAll('[name="context"]')) {
    input.disabled = input.value === primary.value || input.value === prior.value;
    if (input.disabled) input.checked = false;
  }
}
updatePriorOptions();
updateContextOptions();
primary.addEventListener('change', async () => {
  const request = ++suggestionRequest;
  const primaryId = primary.value;
  prior.value = '';
  updatePriorOptions();
  updateContextOptions();
  comparisonStatus.textContent = '';
  if (!primaryId) return;
  try {
    const response = await fetch(`/api/company-filings/${primaryId}/prior`);
    if (!response.ok) throw new Error();
    const { prior: candidate } = await response.json();
    if (
      request !== suggestionRequest ||
      primary.value !== primaryId ||
      !candidate
    )
      return;
    const primaryOption = primary.selectedOptions[0];
    const primaryDate = (primaryOption?.dataset.filedAt || '').slice(0, 10);
    if (
      !candidate.filed_at ||
      !primaryDate ||
      candidate.filed_at.slice(0, 10) >= primaryDate ||
      candidate.form_type !== primaryOption.dataset.formType ||
      !candidate.report_date ||
      !primaryOption.dataset.reportDate ||
      candidate.report_date >= primaryOption.dataset.reportDate
    )
      return;
    if (![...prior.options].some((option) => option.value === candidate.id)) {
      const option = document.createElement('option');
      option.value = candidate.id;
      option.dataset.filedAt = candidate.filed_at;
      option.dataset.formType = candidate.form_type;
      option.dataset.reportDate = candidate.report_date;
      option.textContent = `${candidate.form_type} · ${candidate.title} · ${candidate.report_date}`;
      priorOptions.push(option);
      prior.append(option);
    }
    prior.value = candidate.id;
    updateContextOptions();
    comparisonStatus.textContent = de ? 'Vergleich vorgeschlagen.' : 'Comparison suggested.';
  } catch {
    if (request === suggestionRequest)
      comparisonStatus.textContent = de
        ? 'Vergleich nicht verfügbar.'
        : 'Comparison unavailable.';
  }
});
// A user-selected comparison takes precedence over a pending automatic proposal.
prior.addEventListener('change', () => {
  suggestionRequest += 1;
  comparisonStatus.textContent = '';
  updateContextOptions();
});

let runningReport = false;
async function startReport(button, uploadIds = null) {
  if (runningReport || !primary.reportValidity()) return;
  runningReport = true;
  suggestionRequest += 1;
  const selection = collectSelection();
  const runWasDisabled = runButton.disabled;
  const finish = () => {
    runningReport = false;
    runButton.disabled = runWasDisabled;
    if (!uploadIds) return;
    button.disabled = !button.closest('form').querySelector('#confirm-staged-upload').checked;
  };
  resultLink.hidden = true;
  showLoading(de ? 'Bericht wird gestartet …' : 'Starting report…');
  status.focus();
  button.disabled = true;
  runButton.disabled = true;
  try {
    const response = await fetch('/api/report-runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ companyId: pageData.id, ...selection, ...(uploadIds ? { failedRunId: pageData.reportId, uploadIds } : {}) }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    if (uploadIds) {
      pageData.stagedUpload = null;
      const form = button.closest('form');
      form.querySelector('#confirm-staged-upload').checked = false;
      form.querySelector('#confirm-staged-upload').disabled = true;
      button.hidden = true;
      form.querySelector('#stage-upload').disabled = false;
      form.querySelector('[role="status"]').textContent = de ? 'Neuer Bericht eingereiht.' : 'New report queued.';
    }
    if (pageData.reportId)
      history.replaceState(history.state, '', reportPageUrl(pageData.reportId));
    resultLink.href = reportPageUrl(result.id, selection);
    resultLink.hidden = false;
    showLoading(de ? 'Bericht wird erstellt …' : 'Building report…');
    const poll = async () => {
      try {
        const response = await fetch(`/api/report-runs/${result.id}?status=1`);
        if (!response.ok) throw new Error();
        const run = await response.json();
        if (['queued', 'running'].includes(run.status)) {
          showLoading(run.stage && run.stage !== run.status
            ? (pageData.labels?.[run.stage] || (de ? 'Bericht wird erstellt …' : 'Building report…'))
            : (de ? 'Bericht wird erstellt …' : 'Building report…'), run.stage);
          window.setTimeout(poll, 15000);
          return;
        }
        status.textContent = `${pageData.labels[run.status] || run.status}${run.error ? ` — ${run.error}` : ''}`;
        status.classList.remove('is-loading');
        finish();
      } catch {
        showLoading(de
          ? 'Berichtsstatus kann nicht geladen werden. Erneuter Versuch …'
          : 'Report status is temporarily unavailable. Retrying…');
        window.setTimeout(poll, 15000);
      }
    };
    window.setTimeout(poll, 1500);
  } catch (error) {
    status.textContent = error.message || (de ? 'Bericht konnte nicht gestartet werden.' : 'Could not start the report.');
    status.classList.remove('is-loading');
    finish();
    if (uploadIds) button.closest('form').querySelector('#stage-upload').disabled = false;
  }
}
document.getElementById('report-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!runButton.disabled) startReport(runButton);
});
document.getElementById('retry-uploaded-report')?.addEventListener('click', (event) => {
  const upload = pageData.stagedUpload;
  if (!upload || !document.getElementById('confirm-staged-upload').checked) return;
  const selection = collectSelection();
  if (![selection.primaryId, selection.priorId, ...selection.additionalIds].includes(upload.filingId)) {
    status.textContent = de
      ? 'Wählen Sie das Dokument erneut als Haupt-, Vergleichs- oder Kontextdokument aus.'
      : 'Select this filing again as the primary, prior, or context document.';
    return;
  }
  startReport(event.currentTarget, { [upload.filingId]: upload.uploadId });
});
document.getElementById('confirm-staged-upload')?.addEventListener('change', (event) => {
  document.getElementById('retry-uploaded-report').disabled = !event.currentTarget.checked;
});

document.getElementById('stage-upload')?.addEventListener('click', async (event) => {
  const form = event.currentTarget.closest('form'),
    file = form.querySelector('[name="upload-file"]').files[0],
    language = form.querySelector('[name="upload-language"]').value,
    confirm = form.querySelector('[name="confirm-upload"]').checked,
    message = form.querySelector('[role="status"]'),
    button = event.currentTarget;
  if (!file || !confirm || !['en', 'de'].includes(language)) {
    message.textContent = de
      ? 'Wählen Sie die Datei und ihre Sprache aus und bestätigen Sie die Zuordnung.'
      : 'Choose the file and its language and confirm that it matches the publication.';
    return;
  }
  if (!file.size || file.size > 25 * 1024 * 1024) {
    message.textContent = de ? 'Bitte ein Dokument bis 25 MiB auswählen.' : 'Choose a document up to 25 MiB.';
    return;
  }
  button.disabled = true;
  pageData.stagedUpload = null;
  const confirmation = form.querySelector('#confirm-staged-upload');
  confirmation.checked = false;
  confirmation.disabled = true;
  form.querySelector('#retry-uploaded-report').hidden = true;
  form.querySelector('#retry-uploaded-report').disabled = true;
  message.textContent = de ? 'Dokument wird bereitgestellt …' : 'Staging document…';
  try {
    const query = new URLSearchParams({ filingId: form.dataset.filingId, filename: file.name, language });
    const response = await fetch(`/api/report-runs/${pageData.reportId}/upload?${query}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: file,
    });
    if (!response.ok) throw new Error((await response.text()).trim());
    const result = await response.json();
    if (typeof result.uploadId !== 'string' || !/^[a-f0-9-]{36}$/.test(result.uploadId)) throw new Error('Upload response was invalid.');
    pageData.stagedUpload = { filingId: form.dataset.filingId, uploadId: result.uploadId };
    form.querySelector('#retry-uploaded-report').hidden = false;
    confirmation.disabled = false;
    message.textContent = de
      ? 'Dokument bereitgestellt. Bestätigen Sie unten, um einen neuen Bericht zu starten.'
      : 'Document staged. Confirm below to start a new report.';
  } catch (error) {
    message.textContent = error.message || (de ? 'Hochladen fehlgeschlagen.' : 'Upload failed.');
    button.disabled = false;
  }
});

if (pageData.reportId && ['queued', 'running'].includes(pageData.reportStatus)) {
  const reportStatus = document.getElementById('report-status');
  async function pollSelectedReport() {
    try {
      const response = await fetch(`/api/report-runs/${pageData.reportId}?status=1`);
      if (!response.ok) throw new Error();
      const run = await response.json();
      if (!['queued', 'running'].includes(run.status)) {
        location.replace(reportPageUrl(pageData.reportId));
        return;
      }
      reportStatus.textContent = pageData.labels[run.stage] || '';
    } catch {
      reportStatus.textContent = de ? 'Status nicht verfügbar.' : 'Status unavailable.';
    }
    window.setTimeout(pollSelectedReport, 15000);
  }
  window.setTimeout(pollSelectedReport, 15000);
}
