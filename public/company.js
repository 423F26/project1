const primary = document.getElementById('primary');
const prior = document.getElementById('prior');
const status = document.getElementById('status');
const reportOutput = document.getElementById('report-output');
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
  reportOutput.replaceChildren();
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
    showLoading(de ? 'Bericht wird erstellt …' : 'Building report…');
    const poll = async () => {
      try {
        const response = await fetch(`/api/report-runs/${result.id}?status=1`);
        if (!response.ok) throw new Error();
        const run = await response.json();
        if (['queued', 'running'].includes(run.status)) {
          showLoading(run.stage && run.stage !== run.status
            ? `${de ? 'Bericht wird erstellt' : 'Building report'}: ${run.stage}`
            : (de ? 'Bericht wird erstellt …' : 'Building report…'));
          window.setTimeout(poll, 3000);
          return;
        }
        const rendered = await fetch(`/api/report-runs/${result.id}?render=1&lang=${pageData.lang}`);
        if (!rendered.ok) throw new Error();
        const report = await rendered.json();
        reportOutput.innerHTML = report.html;
        status.textContent = '';
        status.classList.remove('is-loading');
        button.disabled = false;
      } catch {
        showLoading(de
          ? 'Berichtsstatus kann nicht geladen werden. Erneuter Versuch …'
          : 'Report status is temporarily unavailable. Retrying…');
        window.setTimeout(poll, 5000);
      }
    };
    window.setTimeout(poll, 1500);
  } catch (error) {
    status.textContent = error.message || (de ? 'Bericht konnte nicht gestartet werden.' : 'Could not start the report.');
    status.classList.remove('is-loading');
    button.disabled = false;
  }
});
