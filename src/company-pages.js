'use strict';
const { readFileSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const sanitize = require('sanitize-html');
const esc = (v) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ],
  );
const idPattern = /^(?:us-\d{10}|de-[a-f0-9]{64})$/;
const uuidPattern = /^[a-f0-9-]{36}$/;
const json = (value) => JSON.stringify(value).replace(/</g, '\\u003c');
const style = readFileSync(join(__dirname, '../public/company.css'), 'utf8');
const companyScript = readFileSync(
  join(__dirname, '../public/company.js'),
  'utf8',
);
const states = {
  queued: ['Queued', 'In der Warteschlange'],
  running: ['In progress', 'In Bearbeitung'],
  partial: ['Partial report', 'Teilbericht'],
  complete: ['Complete', 'Abgeschlossen'],
  unavailable: ['Unavailable', 'Nicht verfügbar'],
  failed: ['Failed', 'Fehlgeschlagen'],
  fetching: ['Retrieving document', 'Dokument wird abgerufen'],
  retrieving: ['Retrieving documents', 'Dokumente werden abgerufen'],
  extracting: ['Reading document', 'Dokument wird gelesen'],
  translating: ['Translating', 'Übersetzung läuft'],
  classifying: ['Analyzing sentiment', 'Sentiment wird analysiert'],
  reviewing: ['Reviewing passages', 'Textstellen werden geprüft'],
  summarizing: ['Writing summary', 'Zusammenfassung wird erstellt'],
  reconciling: ['Checking findings', 'Befunde werden abgeglichen'],
  comparing: ['Comparing filings', 'Einreichungen werden verglichen'],
  'company-assessment': [
    'Updating company assessment',
    'Unternehmensüberblick wird aktualisiert',
  ],
  starting: ['Starting', 'Wird gestartet'],
  recovered: ['Queued after restart', 'Nach Neustart eingereiht'],
  finished: ['Finished', 'Beendet'],
  pruned: ['Removed by storage quota', 'Wegen Speicherlimit entfernt'],
  retrieved: ['Document retrieved', 'Dokument abgerufen'],
  publisher: ['Publisher document', 'Original des Herausgebers'],
  registry: ['Registry document', 'Registerdokument'],
  issuer: ['Issuer document', 'Dokument des Unternehmens'],
  manual_upload: ['Uploaded original', 'Hochgeladenes Original'],
};
function stateText(value, lang) {
  return esc(states[value]?.[lang === 'de' ? 1 : 0] || value || '');
}
function selectionFor(catalog, companyId, raw) {
  const state = raw ? JSON.parse(raw) : {};
  if (!state || typeof state !== 'object' || Array.isArray(state))
    throw new Error('Invalid filing selection.');
  const { primaryId = '', priorId = '', additionalIds = [] } = state;
  if (
    typeof primaryId !== 'string' ||
    typeof priorId !== 'string' ||
    !Array.isArray(additionalIds) ||
    additionalIds.length > 40
  )
    throw new Error('Invalid filing selection.');
  if (
    additionalIds.some(
      (id) => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id),
    )
  )
    throw new Error('Invalid filing selection.');
  for (const id of [primaryId, priorId, ...additionalIds].filter(Boolean)) {
    if (
      typeof id !== 'string' ||
      !/^[a-f0-9]{64}$/.test(id) ||
      catalog.filing(id)?.company_id !== companyId
    )
      throw new Error('Choose cached filings from the same company.');
  }
  return { primaryId, priorId, additionalIds: [...new Set(additionalIds)] };
}
function page(title, body, data, script = '') {
  const inline = `const pageData=${json(data)};
try {
  const saved=localStorage.getItem('pageLanguage');
  if (!new URLSearchParams(location.search).has('lang') && saved==='de' && pageData.lang!=='de') {
    const target=new URL(location.href);target.searchParams.set('lang','de');location.replace(target.pathname+target.search);
  } else localStorage.setItem('pageLanguage',pageData.lang);
} catch {}
const languageSelect=document.getElementById('language-select');
if(languageSelect){languageSelect.value=pageData.lang;languageSelect.addEventListener('change',()=>{const lang=languageSelect.value==='de'?'de':'en';try{localStorage.setItem('pageLanguage',lang)}catch{}const target=new URL(location.href);target.searchParams.set('lang',lang);if(typeof collectSelection==='function')target.searchParams.set('state',JSON.stringify(collectSelection()));if(typeof saveReviewDraft==='function')saveReviewDraft();location.assign(target.pathname+target.search+target.hash)});}
${script}

`;
  const html = `<!doctype html><html lang="${data.lang || 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Zwicky | ${esc(title)}</title><style>${style}</style></head><body><a class="skip" href="#main">${data.lang === 'de' ? 'Zum Inhalt' : 'Skip to content'}</a><main id="main" tabindex="-1"><header class="page-header"><a class="product-name" href="/">Zwicky</a><label class="language-picker"><span class="visually-hidden">${data.lang === 'de' ? 'Sprache' : 'Language'}</span><select id="language-select" aria-label="${data.lang === 'de' ? 'Sprache' : 'Language'}"><option value="en"${data.lang === 'en' ? ' selected' : ''}>English</option><option value="de"${data.lang === 'de' ? ' selected' : ''}>Deutsch</option></select></label></header>${body}</main><script type="module" data-cfasync="false">${inline}</script></body></html>`;
  return {
    html,
    csp: `default-src 'none'; style-src 'unsafe-inline'; script-src 'self' 'sha256-${createHash('sha256').update(inline).digest('base64')}'; connect-src 'self'; worker-src 'self'; img-src 'self' data:; frame-src 'self'; form-action 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`,
  };
}
function bilingual(value, lang) {
  return esc(value?.[lang] || value?.en || '');
}
function evidence(items, lang, reportId, target = 'what-changed') {
  return (items || [])
    .map(
      (e) =>
        `<blockquote><a href="/documents/${esc(e.filingId)}?report=${esc(reportId)}&anchor=${encodeURIComponent(e.anchor || '')}&evidence=${createHash(
          'sha256',
        )
          .update(JSON.stringify([target, e.quote]))
          .digest('hex')
          .slice(
            0,
            16,
          )}&lang=${lang}">${esc(e.quote)}</a><br><small>${esc(e.reference || e.anchor)}${e.period ? ` · ${lang === 'de' ? 'Berichtszeitraum' : 'Filing period'}: ${esc(e.period)}` : ''}</small></blockquote>`,
    )
    .join('');
}
function reportScore(r, p, de) {
  const label = de ? 'Bias-Score der ausgewählten Einreichungen' : 'Bias score for the selected filings';
  const verified = p.filings?.length && p.filings.every((filing) =>
    filing.status === 'retrieved' &&
    filing.coverage?.extractionGaps === false &&
    filing.coverage?.tablesVerified === true,
  );
  let result;
  if (r.status !== 'complete' || p.coverage?.complete !== true || !verified) {
    result = de
      ? 'Nicht ausgewiesen: Die Prüfung der Dokumente und Tabellen ist nicht vollständig validiert.'
      : 'Withheld: Full-document and table review has not been validated.';
  } else if (p.scoreGate !== 'approved') {
    result = de
      ? 'Nicht ausgewiesen: Die Kalibrierung für Englisch und Deutsch wurde noch nicht freigegeben.'
      : 'Withheld: English and German calibration has not been approved.';
  } else if (Number.isInteger(p.score) && p.score >= 0 && p.score <= 100) {
    result = `${p.score}/100`;
  } else {
    result = de ? 'Kein berechneter Score gespeichert.' : 'No calculated score was saved.';
  }
  const review = p.review
    ? `<p>${de
      ? `Menschliche Prüfung durch ${esc(p.review.reviewer)}. Kalibrierungsreferenzen — en: ${esc(p.review.calibration?.en)}; de: ${esc(p.review.calibration?.de)}.`
      : `Human review recorded by ${esc(p.review.reviewer)}. Calibration references — en: ${esc(p.review.calibration?.en)}; de: ${esc(p.review.calibration?.de)}.`}</p>`
    : '';
  return `<p><strong>${label}:</strong> ${result}</p>${review}
    <details><summary>${de ? 'Wie wird der Score berechnet?' : 'How is the score calculated?'}</summary>
    <p>${de
      ? '100 steht für die geringste, 0 für die stärkste festgestellte Verzerrung. Abzüge beruhen auf Sprache, Lenkung und finanzieller Bedeutung und werden nach Beleglage und Wiederholung gewichtet.'
      : '100 means the least detected bias and 0 the most. Penalties depend on language, steering, and financial importance, weighted by evidence and repetition.'}
    <a href="https://github.com/423F26/project1/blob/main/docs/BIAS.md#score-design">${de ? 'Formel und Beispiele' : 'Formula and examples'}</a></p></details>`;
}
function reportBody(r, lang) {
  const de = lang === 'de',
    p = r.payload ? JSON.parse(r.payload) : null;
  if (!p)
    return `<h1>${de ? 'Bericht' : 'Report'}</h1><p>${stateText(r.status, lang)}</p><p>${esc(r.error)}</p><p id="status" role="status">${r.stage !== r.status && ['queued', 'running'].includes(r.status) ? stateText(r.stage, lang) : ''}</p>`;
  const filings = p.filings || [];
  const roles = de
    ? { primary: 'Haupteinreichung', prior: 'Vergleichseinreichung', context: 'Kontext' }
    : { primary: 'Primary filing', prior: 'Prior filing', context: 'Context' };
  const { reviewed, total, rejected } = p.coverage || {};
  const comparisonUnavailable = !r.prior_id
    ? (de ? 'Keine Vergleichseinreichung ausgewählt.' : 'No prior filing was selected.')
    : (de ? 'Keine validierten vergleichbaren Änderungen verfügbar.' : 'No validated comparable changes available.');
  const coverage = Number.isInteger(reviewed) && Number.isInteger(total)
    ? `<p>${de ? `${reviewed} von ${total} verfügbaren Textstellen verarbeitet.` : `${reviewed} of ${total} available passages processed.`} ${Number.isInteger(rejected) && rejected > 0 ? (de ? `${rejected} Modellbeiträge haben die Validierung nicht bestanden.` : `${rejected} model entries did not pass validation.`) : ''}</p>`
    : '';
  return `<h1>${de ? 'Unternehmensbericht' : 'Company report'}</h1><p>${esc(r.created_at)} · ${stateText(r.status, lang)}</p><p id="status" role="status">${r.stage !== r.status && ['queued', 'running'].includes(r.status) ? stateText(r.stage, lang) : ''}</p>
  <section aria-labelledby="report-sources"><h2 id="report-sources">${de ? 'Dokumente und Prüfumfang' : 'Documents and review coverage'}</h2>
  ${filings.length ? `<ul>${filings.map((f) => {
    const name = `${esc(f.formType)} ${esc(f.title)} (${esc(f.period)})`;
    const document = f.status === 'retrieved' ? `<a href="/documents/${esc(f.id)}?report=${esc(r.id)}&lang=${lang}">${name}</a>` : name;
    return `<li><p>${roles[f.role] ? `${roles[f.role]}: ` : ''}${document} · ${stateText(f.status, lang)}${f.error ? ` — ${esc(f.error)}` : ''}${f.coverage?.extractionGaps ? (de ? ' · Nicht alle Seiten waren lesbar.' : ' · Some pages could not be read.') : ''}</p></li>`;
  }).join('')}</ul>` : `<p>${de ? 'Keine Dokumentdetails gespeichert.' : 'No document details were saved.'}</p>`}
  ${coverage}<p>${bilingual(p.limits, lang)}</p>${r.error ? `<p>${esc(r.error)}</p>` : ''}</section>
  <section id="what-changed"><h2>${de ? 'Was hat sich geändert?' : 'What changed'}</h2>${(p.summary || []).map((x) => `<p>${bilingual(x.text, lang)}</p>${evidence(x.evidence, lang, r.id)}`).join('') || `<p>${de ? 'Keine validierten Offenlegungen für die Zusammenfassung.' : 'No validated disclosures for the summary.'}</p>`}${(p.changes || []).map((x) => `<p>${bilingual(x.text, lang)}</p>${x.delta !== undefined ? `<p>${de ? 'Absolute Änderung' : 'Absolute change'}: ${esc(x.delta)} ${/^(%|percent|prozent)$/i.test(x.unit) ? (de ? 'Prozentpunkte' : 'percentage points') : esc(x.unit)} (${esc(x.periods)})</p>` : ''}${evidence(x.evidence, lang, r.id)}`).join('') || `<p>${comparisonUnavailable}</p>`}</section>
  <section id="bias-review"><h2>${de ? 'Bias-Prüfung' : 'Bias review'}</h2>${reportScore(r, p, de)}${(p.findings || []).map((f, i) => `<article id="finding-${i}"><h3>${bilingual(f.title, lang)}</h3><p>${f.label === 'supported finding' ? (de ? 'Belegter Befund' : 'Supported finding') : de ? 'Möglicher Anlass zur Sorge' : 'Potential concern'}</p><p>${bilingual(f.explanation, lang)}</p><p>${bilingual(f.uncertainty, lang)}</p><p>${de ? 'Bewertungen (Sprache / Lenkung / finanzielle Bedeutung)' : 'Ratings (language / steering / financial importance)'}: ${esc(f.language)} / ${esc(f.steering)} / ${esc(f.importance)}</p>${evidence(f.evidence, lang, r.id, `finding-${i}`)}</article>`).join('') || `<p>${de ? 'Keine validierten Befunde. Dies belegt keine Neutralität.' : 'No validated findings. This does not establish neutrality.'}</p>`}</section>
  <section id="financial-risk"><h2>${de ? 'Finanzielles Risikoprofil' : 'Financial risk profile'}</h2>${[
    'liquidity',
    'leverage',
    'cash_flow',
    'market_exposure',
  ]
    .map(
      (k) =>
        `<article><h3>${{ liquidity: de ? 'Liquidität und Verpflichtungen' : 'Liquidity and obligations', leverage: de ? 'Verschuldung' : 'Debt and leverage', cash_flow: de ? 'Cashflow' : 'Cash flow', market_exposure: de ? 'Marktrisiken' : 'Market exposure' }[k]}</h3>${
          (p.risks || [])
            .filter((x) => x.category === k)
            .map(
              (x) =>
                `<p>${bilingual(x.text, lang)} — ${esc(x.value)} ${esc(x.unit)} · ${esc(x.period)}</p><p>${bilingual(x.definition, lang)}</p>${evidence(x.evidence, lang, r.id, 'financial-risk')}`,
            )
            .join('') || `<p>${de ? 'Kein validierter Wert mit Einheit, Zeitraum und Beleg.' : 'No validated value with a unit, period, and source citation.'}</p>`
        }</article>`,
    )
    .join('')}</section>`;
}
const reviewScript = `
const reviewJson = document.getElementById('review-json');
const reviewMessage = document.getElementById('review-message');
const loadReview = document.getElementById('review-load');
const finalizeReview = document.getElementById('review-finalize');
const draftKey = 'report-review:' + location.pathname;
try {
  reviewJson.value = sessionStorage.getItem(draftKey) || '';
  sessionStorage.removeItem(draftKey);
} catch {}
function saveReviewDraft() {
  try { sessionStorage.setItem(draftKey, reviewJson.value); } catch {}
}
async function submitReview(finalize) {
  loadReview.disabled = true;
  finalizeReview.disabled = true;
  reviewMessage.textContent = pageData.lang === 'de' ? 'Wird verarbeitet…' : 'Working…';
  try {
    const approval = finalize ? JSON.parse(reviewJson.value) : null;
    const response = await fetch('/api' + location.pathname + '/review', {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify(finalize ? {approval} : {})
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    if (finalize) location.reload();
    else { reviewJson.value = JSON.stringify(result, null, 2); reviewJson.focus(); }
    reviewMessage.textContent = '';
  } catch (error) { reviewMessage.textContent = error.message; }
  finally { loadReview.disabled = false; finalizeReview.disabled = false; }
}
loadReview.addEventListener('click', () => submitReview(false));
finalizeReview.addEventListener('click', () => submitReview(true));
`;
function reviewPanel(de) {
  return `<section><h2>${de ? 'Prüfung abschließen' : 'Finalize reviewed report'}</h2>
    <ol><li>${de ? 'Öffnen Sie oben alle Originale. Prüfen Sie Text, Tabellen, Fußnoten, Einheiten und Zeiträume.' : 'Open every original above. Review the full text, tables, footnotes, units, and periods.'}</li>
    <li>${de ? 'Laden Sie die Vorlage. Tragen Sie Ihren Namen und die freigegebenen Kalibrierungsnachweise für en und de ein.' : 'Load the template. Enter your name and the team-approved calibration references for en and de.'}</li>
    <li>${de ? 'Setzen Sie fullDocumentReviewed und tablesVerified für jedes geprüfte Dokument auf true. Korrigieren Sie alle vier Ergebnislisten und lassen Sie die Prüfsummen unverändert.' : 'Set fullDocumentReviewed and tablesVerified to true for each checked filing. Correct all four result lists, keeping exact citations. Leave the hashes unchanged.'}</li>
    <li>${de ? 'Setzen Sie biasReviewComplete erst nach einer vollständigen Bias-Prüfung auf true. Schließen Sie den Bericht ab, um den Score anzuzeigen.' : 'Set biasReviewComplete to true only after completing the bias review. Finalize to publish the score.'}</li></ol>
    <button id="review-load" type="button">${de ? 'Vorlage laden' : 'Load review template'}</button>
    <p><label for="review-json">${de ? 'Prüfung (JSON)' : 'Review (JSON)'}</label></p>
    <textarea id="review-json" rows="14" style="width:100%;max-width:100%"></textarea>
    <p><button id="review-finalize" type="button">${de ? 'Bericht abschließen' : 'Finalize report'}</button></p>
    <p id="review-message" role="status"></p></section>`;
}
const reportScript = `if(['queued','running'].includes(pageData.status)){async function poll(){try{const response=await fetch('/api/report-runs/'+location.pathname.split('/').pop()+'?status=1');if(!response.ok)throw Error(pageData.lang==='de'?'Status nicht verfügbar.':'Status unavailable.');const run=await response.json();document.getElementById('status').textContent=(run.stage === run.status ? '' : pageData.labels[run.stage]||run.stage)+(run.error?': '+run.error:'');if(!['queued','running'].includes(run.status)){location.reload();return;}}catch(error){document.getElementById('status').textContent=error.message;}setTimeout(poll,15000);}setTimeout(poll,15000);}`;
async function handleCompanyRequest({
  request,
  response,
  url,
  options,
  catalog,
  reply,
  readJsonBody,
}) {
  const path = url.pathname;
  const send = (status, body, extra = {}) => {
    reply(response, status, body, extra);
    return true;
  };
  const sendJson = (status, data) =>
    send(status, JSON.stringify(data), {
      'content-type': 'application/json; charset=utf-8',
    });
  if (
    request.method === 'GET' &&
    (request.headers['transfer-encoding'] ||
      (request.headers['content-length'] &&
        request.headers['content-length'] !== '0'))
  )
    return send(413, 'Request body not accepted.\n');
  if (path.startsWith('/viewer-assets/')) {
    const assets = {
      'pdf.mjs': 'pdfjs-dist/legacy/build/pdf.mjs',
      'pdf.worker.mjs': 'pdfjs-dist/legacy/build/pdf.worker.mjs',
    };
    const asset = assets[path.slice('/viewer-assets/'.length)];
    if (!asset) return send(404, 'Not found.\n');
    return send(200, readFileSync(require.resolve(asset)), {
      'content-type': 'text/javascript; charset=utf-8',
    });
  }
  if (!catalog)
    return sendJson(503, { error: 'Company reports are not configured.' });
  const lang = url.searchParams.get('lang') === 'de' ? 'de' : 'en',
    de = lang === 'de';
  try {
    const review = /^\/api\/reports\/([a-f0-9-]{36})\/review$/.exec(path);
    if (review && request.method === 'POST') {
      if (request.headers.origin !== `https://${request.headers.host}` ||
          request.headers['sec-fetch-site'] === 'cross-site')
        return sendJson(403, { error: 'Cross-origin request rejected.' });
      if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || ''))
        return sendJson(415, { error: 'Expected JSON.' });
      response.requestDeadline = setTimeout(() => request.destroy(), 30000);
      response.requestDeadline.unref();
      const body = await readJsonBody(request, 8 * 1024 * 1024);
      if (!body || typeof body !== 'object' || Array.isArray(body) ||
          ('approval' in body && (!body.approval || typeof body.approval !== 'object' || Array.isArray(body.approval))))
        return sendJson(400, { error: 'Expected a review object.' });
      const { approval } = body;
      const args = ['-B', join(__dirname, 'review_report.py'), review[1]];
      if (approval != null) args.push('--approval', '-');
      const dataDir = options.analysisDataDir || '/analysis';
      return await new Promise((resolve) => {
        const child = execFile('python3', args, {
          timeout: 20000,
          maxBuffer: 8 * 1024 * 1024,
          env: { PATH: process.env.PATH, ANALYSIS_DATA_DIR: dataDir, ANALYSIS_DB_PATH: join(dataDir, 'analysis.sqlite') },
        }, (error, stdout, stderr) => {
          if (error) return resolve(sendJson(422, { error: stderr.trim() || 'Review could not be processed.' }));
          try {
            resolve(sendJson(200, approval == null ? JSON.parse(stdout) : { finalized: true }));
          } catch {
            resolve(sendJson(502, { error: 'Review returned an invalid response.' }));
          }
        });
        child.stdin.on('error', () => {});
        child.stdin.end(approval == null ? undefined : JSON.stringify(approval));
      });
    }
    if (path === '/api/report-runs' && request.method === 'POST') {
      if (
        (request.headers.origin &&
          request.headers.origin !== `https://${request.headers.host}`) ||
        request.headers['sec-fetch-site'] === 'cross-site'
      )
        return send(403, 'Cross-origin request rejected.\n');
      if (
        request.headers['transfer-encoding'] ||
        Number(request.headers['content-length'] || 0) > 16384
      )
        return send(413, 'Request too large.\n');
      if (
        !/^application\/json(?:\s*;|$)/i.test(
          request.headers['content-type'] || '',
        )
      )
        return send(415, 'Expected JSON.\n');
      response.requestDeadline = setTimeout(() => request.destroy(), 5000);
      response.requestDeadline.unref();
      const body = await readJsonBody(request);
      const r = catalog.enqueueReport(body || {});
      return sendJson(202, { id: r.id, status: r.status });
    }
    const prior = /^\/api\/company-filings\/([a-f0-9]{64})\/prior$/.exec(path);
    if (prior) return sendJson(200, { prior: catalog.prior(prior[1]) });
    const company = /^\/(api\/)?companies\/([^/]+)$/.exec(path);
    if (company) {
      if (!idPattern.test(company[2])) return send(404, 'Not found.\n');
      const offset = Number(url.searchParams.get('offset') || 0),
        reportOffset = Number(url.searchParams.get('reportOffset') || 0),
        form = url.searchParams.get('form') || '',
        year = url.searchParams.get('year') || '',
        topic = url.searchParams.get('topic') || '';
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset > 1000000 ||
        !Number.isSafeInteger(reportOffset) ||
        reportOffset < 0 ||
        reportOffset > 1000000 ||
        !/^[-A-Za-z0-9]{0,12}$/.test(form) ||
        (year && !/^\d{4}$/.test(year)) ||
        !['', 'revenue', 'estimates', 'depreciation', 'non_gaap'].includes(
          topic,
        )
      )
        return send(400, 'Invalid company filters.\n');
      const c = catalog.company(company[2], {
        offset,
        reportOffset,
        form,
        year,
        topic,
      });
      if (!c) return send(404, 'Company not found.\n');
      if (company[1]) return sendJson(200, c);
      const selection = selectionFor(
        catalog,
        c.id,
        url.searchParams.get('state'),
      );
      const available = new Map(c.filings.map((f) => [f.id, f]));
      for (const id of [selection.primaryId, selection.priorId].filter(Boolean))
        available.set(id, catalog.filing(id));
      const opts = (selected) =>
        [...available.values()]
          .map(
            (f) =>
              `<option value="${f.id}" data-filed-at="${esc(f.filed_at)}" data-report-date="${esc(f.report_date)}" data-form-type="${esc(f.form_type)}"${f.id === selected ? ' selected' : ''}>${esc(f.form_type)} · ${esc(f.title)} · ${esc(f.report_date || f.filed_at || '—')}</option>`,
          )
          .join('');
      const body = `<h1>${esc(c.name)}</h1><p class="muted">${c.market === 'US' ? `${de ? 'Vereinigte Staaten' : 'United States'} · ${esc(c.ticker)} · CIK ${esc(c.identity)}` : de ? 'Deutschland' : 'Germany'}</p><section><h2>${de ? 'Bericht manuell starten' : 'Run report manually'}</h2><div class="controls"><label>${de ? 'Hauptdokument' : 'Primary filing'}<select id="primary"><option value="">${de ? 'Auswählen' : 'Choose filing'}</option>${opts(selection.primaryId)}</select></label><label>${de ? 'Vergleich bestätigen oder weglassen' : 'Confirm or omit prior filing'}<select id="prior"${selection.primaryId ? '' : ' disabled'}><option value="">${de ? 'Kein Vergleich' : 'No comparison'}</option>${opts(selection.priorId)}</select></label></div><p>${de ? 'Wählen Sie das Hauptdokument und optional einen Vergleichszeitraum. Ein passender früherer Bericht kann vorgeschlagen werden.' : 'Choose a primary filing and optionally a prior period for comparison. A matching earlier filing may be suggested.'}</p><div class="report-actions"><button id="run" class="primary-action">${de ? 'Auswahl bestätigen und Bericht starten' : 'Confirm selection and run report'}</button></div><div id="report-output" aria-live="polite"></div><p id="status" role="status"></p></section>`;
      const p = page(
        c.name,
        body,
        { lang, id: c.id, selection },
        companyScript,
      );
      return send(200, p.html, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': p.csp,
      });
    }
    const report = /^\/(api\/report-runs|reports)\/([a-f0-9-]{36})$/.exec(path);
    if (report) {
      const r =
        url.searchParams.get('status') === '1'
          ? catalog.reportStatus(report[2])
          : catalog.report(report[2]);
      if (!r) return send(404, 'Report not found.\n');
      if (report[1].startsWith('api') && url.searchParams.get('render') === '1')
        return sendJson(200, { html: reportBody(r, lang) });
      if (report[1].startsWith('api'))
        return sendJson(200, {
          ...r,
          payload: r.payload ? JSON.parse(r.payload) : null,
        });
      const canReview = r.status === 'partial' && r.stage === 'finished' && !!r.payload;
      const p = page(
        'Company report',
        `<p><a href="/companies/${r.company_id}?lang=${lang}">${de ? 'Zum Unternehmen' : 'Back to company'}</a></p>${reportBody(r, lang)}${canReview ? reviewPanel(de) : ''}`,
        {
          lang,
          status: r.status,
          labels: Object.fromEntries(
            Object.entries(states).map(([key, labels]) => [
              key,
              labels[de ? 1 : 0],
            ]),
          ),
        },
        reportScript + (canReview ? reviewScript : ''),
      );
      return send(200, p.html, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': p.csp,
      });
    }
    const document = /^\/documents\/([a-f0-9]{64})(\/source)?$/.exec(path);
    if (document) {
      const f = catalog.filing(document[1]),
        d = catalog.document(document[1]);
      if (!f || !d) return send(410, 'Document unavailable or pruned.\n');
      const root = options.analysisDataDir || '/analysis';
      const source = join(root, 'library', `${f.id}.source`);
      if (!existsSync(source))
        return send(410, 'Document unavailable or pruned.\n');
      if (document[2]) {
        if (d.kind === 'pdf')
          return send(200, readFileSync(source), {
            'content-type': 'application/pdf',
            'content-security-policy':
              "default-src 'none'; frame-ancestors 'self'",
          });
        let content = readFileSync(source, 'utf8');
        if (d.kind !== 'html') content = `<pre>${esc(content)}</pre>`;
        content = sanitize(content, {
          allowedTags: sanitize.defaults.allowedTags.concat(['html', 'body']),
          allowedAttributes: {
            '*': ['style'],
            td: ['colspan', 'rowspan', 'style'],
            th: ['colspan', 'rowspan', 'style'],
          },
          allowedStyles: {
            '*': {
              'text-align': [/^(?:left|right|center|justify)$/],
              'font-weight': [/^(?:bold|normal|[1-9]00)$/],
              'font-style': [/^(?:normal|italic)$/],
              'white-space': [/^(?:pre|pre-wrap|normal|nowrap)$/],
              'vertical-align': [/^(?:top|middle|bottom)$/],
              'border-collapse': [/^(?:collapse|separate)$/],
              width: [/^(?:auto|[0-9]{1,3}(?:\.[0-9]+)?(?:px|pt|em|%))$/],
              'font-size': [/^[0-9]{1,2}(?:\.[0-9]+)?(?:px|pt|em|%)$/],
              'font-family': [/^[a-zA-Z ,'-]+$/],
              padding: [/^[0-9 .pxtem%]+$/],
              margin: [/^[0-9 .pxtem%]+$/],
            },
          },
          nonTextTags: [
            'script',
            'style',
            'textarea',
            'option',
            'noscript',
            'iframe',
            'object',
            'svg',
            'math',
          ],
        });
        return send(
          200,
          `<!doctype html><meta charset="utf-8"><style>body{background:#fff;color:#000;font:16px/1.5 Arial}table{border-collapse:collapse}td,th{padding:4px}mark{background:#BFD8ED;color:#000}</style>${content}`,
          {
            'content-type': 'text/html; charset=utf-8',
            'content-security-policy':
              "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox allow-same-origin",
          },
        );
      }
      const provenance = JSON.parse(d.provenance);
      let anchors = [];
      try {
        anchors = JSON.parse(
          readFileSync(join(root, 'library', `${f.id}.anchors.json`), 'utf8'),
        );
      } catch {}
      const rid = url.searchParams.get('report'),
        r = uuidPattern.test(rid || '') ? catalog.report(rid) : null,
        payload = r?.payload ? JSON.parse(r.payload) : null;
      const entries = [];
      for (const key of ['summary', 'changes', 'findings', 'risks'])
        for (const [i, item] of (payload?.[key] || []).entries())
          for (const e of item.evidence || [])
            if (e.filingId === f.id)
              entries.push({
                ...e,
                explanation:
                  (item.explanation || item.text)?.[lang] ||
                  (item.explanation || item.text)?.en ||
                  '',
                target:
                  key === 'findings'
                    ? `finding-${i}`
                    : key === 'risks'
                      ? 'financial-risk'
                      : 'what-changed',
              });
      for (const e of entries)
        e.evidenceKey = createHash('sha256')
          .update(JSON.stringify([e.target, e.quote]))
          .digest('hex')
          .slice(0, 16);
      const p = page(
        f.title,
        `<h1>${esc(f.title)}</h1><p><a href="/companies/${f.company_id}?lang=${lang}">${de ? 'Zum Unternehmen' : 'Company page'}</a> · <a href="${esc(f.url)}" target="_blank" rel="noopener noreferrer">${de ? 'Original (neuer Tab)' : 'Original (new tab)'}</a></p><p>${stateText(provenance.retrieval, lang)}</p>${provenance.upload ? `<p>${de ? 'Vom Nutzer bereitgestellt; Zuordnung nicht unabhängig geprüft.' : 'User-supplied original; publication match not independently verified.'} ${esc(provenance.upload.filename)} · SHA-256: ${esc(provenance.upload.sha256)}</p>` : ''}${(
          provenance.documents || []
        )
          .filter((u) => typeof u === 'string' && u.startsWith('https://'))
          .map(
            (u) =>
              `<p><a href="${esc(u)}" target="_blank" rel="noopener noreferrer">${de ? 'Abgerufene Originalquelle (neuer Tab)' : 'Retrieved original source (new tab)'}</a></p>`,
          )
          .join(
            '',
          )}<div class="document-layout"><div id="viewer" role="region" aria-label="${de ? 'Dokument' : 'Document'}" tabindex="0"></div><aside><h2>${de ? 'Belege und Erläuterungen' : 'Evidence and explanations'}</h2><p id="status" role="status"></p>${entries.map((e, i) => `<article><button data-evidence="${i}">${esc(e.reference || e.anchor)}</button><blockquote>${esc(e.quote)}</blockquote><p>${esc(e.explanation)}</p>${r ? `<a href="/reports/${r.id}?lang=${lang}#${e.target}">${de ? 'Zum Befund' : 'Back to finding'}</a>` : ''}</article>`).join('')}</aside></div>`,
        { lang, kind: d.kind, id: f.id, anchors, entries },
        readFileSync(join(__dirname, '../public/viewer.js'), 'utf8'),
      );
      return send(200, p.html, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': p.csp,
      });
    }
    return send(404, 'Not found.\n');
  } catch (error) {
    return sendJson(error.status || 400, {
      error: error.code ? 'Stored content unavailable.' : error.message,
    });
  }
}
module.exports = { handleCompanyRequest, reportBody };
