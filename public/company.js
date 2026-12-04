const primary = document.getElementById('primary');
const prior = document.getElementById('prior');
const status = document.getElementById('status');
const resultLink = document.getElementById('new-report-link');
const de = pageData.lang === 'de';

function showLoading(message) {
  const bar = document.createElement('span');
  bar.className = 'loading-bar';
  bar.setAttribute('aria-hidden', 'true');
  const label = document.createElement('span');
  label.textContent = message;
  status.replaceChildren(bar, label);
  status.classList.add('is-loading');
}

function collectSelection() {
  return {
    primaryId: primary.value,
    priorId: prior.value,
    additionalIds: pageData.selection.additionalIds,
  };
}

function reportPageUrl(id) {
  const target = new URL(location.href);
  target.searchParams.set('report', id);
  target.searchParams.set('lang', pageData.lang);
  target.searchParams.set('state', JSON.stringify(collectSelection()));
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
updatePriorOptions();
primary.addEventListener('change', async () => {
  const request = ++suggestionRequest;
  const primaryId = primary.value;
  prior.value = '';
  updatePriorOptions();
  status.textContent = '';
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
  } catch {
    if (request === suggestionRequest)
      status.textContent = de
        ? 'Vergleich nicht verfügbar.'
        : 'Comparison unavailable.';
  }
});
// A user-selected comparison takes precedence over a pending automatic proposal.
prior.addEventListener('change', () => {
  suggestionRequest += 1;
});

document.getElementById('run').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  if (resultLink) resultLink.hidden = true;
  status.classList.remove('is-loading');
  button.disabled = true;
  try {
    const response = await fetch('/api/report-runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ companyId: pageData.id, ...collectSelection() }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    if (pageData.reportId)
      history.replaceState(history.state, '', reportPageUrl(pageData.reportId));
    showLoading(de ? 'Bericht wird erstellt …' : 'Building report…');
    const poll = async () => {
      try {
        const response = await fetch(`/api/report-runs/${result.id}?status=1`);
        if (!response.ok) throw new Error();
        const run = await response.json();
        if (['queued', 'running'].includes(run.status)) {
          showLoading(run.stage && run.stage !== run.status
            ? (pageData.labels?.[run.stage] || (de ? 'Bericht wird erstellt …' : 'Building report…'))
            : (de ? 'Bericht wird erstellt …' : 'Building report…'));
          window.setTimeout(poll, 15000);
          return;
        }
        resultLink.href = reportPageUrl(result.id);
        resultLink.hidden = false;
        status.textContent = pageData.labels[run.status] || run.status;
        status.classList.remove('is-loading');
        button.disabled = false;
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
