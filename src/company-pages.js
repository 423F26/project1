'use strict';
const { readFileSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const { createHash } = require('node:crypto');
const sanitize = require('sanitize-html');
const { uploadFailureFiling } = require('./company-store');
const { checkedUrl } = require('./analysis-store');
const esc = (v) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ],
  );
const idPattern = /^(?:us-\d{10}|us-local-[a-f0-9]{64}|de-[a-f0-9]{64})$/;
const uuidPattern = /^[a-f0-9-]{36}$/;
const DEMO_SENTIMENT_PROVENANCE =
  'Illustrative sentiment and manually prepared review of fictional filings; no models were run.';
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
if(languageSelect){languageSelect.value=pageData.lang;languageSelect.addEventListener('change',()=>{const lang=languageSelect.value==='de'?'de':'en';try{localStorage.setItem('pageLanguage',lang)}catch{}const target=new URL(location.href);target.searchParams.set('lang',lang);if(typeof collectSelection==='function'){target.searchParams.set('state',JSON.stringify(collectSelection()));if(pageData.reportId)target.searchParams.set('report',pageData.reportId);}location.assign(target.pathname+target.search+target.hash)});}
${script}

`;
  const html = `<!doctype html><html lang="${data.lang || 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Zwicky | ${esc(title)}</title><style>${style}</style></head><body><a class="skip" href="#main">${data.lang === 'de' ? 'Zum Inhalt' : 'Skip to content'}</a><main id="main" tabindex="-1"><header class="page-header"><a class="product-name" href="/"><span>Zwicky</span><img src="/zwicky-magnifier.png" alt="" aria-hidden="true"></a><label class="language-picker"><span class="visually-hidden">${data.lang === 'de' ? 'Sprache' : 'Language'}</span><select id="language-select" aria-label="${data.lang === 'de' ? 'Sprache' : 'Language'}"><option value="en"${data.lang === 'en' ? ' selected' : ''}>English</option><option value="de"${data.lang === 'de' ? ' selected' : ''}>Deutsch</option></select></label></header>${body}</main><script type="module" data-cfasync="false">${inline}</script></body></html>`;
  return {
    html,
    csp: `default-src 'none'; style-src 'unsafe-inline'; script-src 'self' 'sha256-${createHash('sha256').update(inline).digest('base64')}'; connect-src 'self'; worker-src 'self'; img-src 'self' data:; frame-src 'self'; form-action 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`,
  };
}
function reportSourceHash(payload, filingId) {
  const hash = (Array.isArray(payload?.filings) ? payload.filings : [])
    .find((filing) => filing?.id === filingId)?.source?.sha256;
  return /^[a-f0-9]{64}$/.test(hash || '') ? hash : '';
}
function hasIllustrativeSentiment(payload) {
  return payload?.preprocessing?.status === 'illustrative' &&
    payload.reviewMethod === 'manual' &&
    payload.sentimentExamples?.provenance === DEMO_SENTIMENT_PROVENANCE;
}
function evidenceKey(target, item) {
  return createHash('sha256')
    .update(JSON.stringify([target, item.filingId, item.sourceHash, item.anchor || '', item.quote]))
    .digest('hex')
    .slice(0, 16);
}
function evidence(items, lang, reportId, target = 'what-changed') {
  return (items || [])
    .map(
      (e) =>
        `<blockquote><a href="/documents/${esc(e.filingId)}?report=${esc(reportId)}&amp;anchor=${encodeURIComponent(e.anchor || '')}&amp;evidence=${evidenceKey(target, e)}&amp;sourceHash=${e.sourceHash}&amp;lang=${lang}">${esc(e.quote)}</a><br><small>${esc(e.reference || e.anchor)}${e.period ? ` · ${lang === 'de' ? 'Berichtszeitraum' : 'Filing period'}: ${esc(e.period)}` : ''}</small></blockquote>`,
    )
    .join('');
}
function reportText(value, lang) {
  return String(typeof value === 'string' || typeof value === 'number' ? value : value?.[lang] || value?.en || '');
}
function reportItems(items) {
  return Array.isArray(items)
    ? items.filter((item) => item && typeof item === 'object' && !Array.isArray(item))
    : [];
}
function deduplicate(items, key) {
  const seen = new Map();
  for (const item of reportItems(items)) {
    const signature = key(item);
    const evidence = Array.isArray(item.evidence) ? item.evidence : [];
    if (seen.has(signature)) seen.get(signature).evidence.push(...evidence);
    else seen.set(signature, { ...item, evidence: [...evidence] });
  }
  return [...seen.values()];
}
function reportFindings(payload) {
  return deduplicate(payload?.findings, (f) =>
    JSON.stringify([
      ...[f.title, f.explanation, f.uncertainty].flatMap((value) =>
        ['en', 'de'].map((lang) => reportText(value, lang).trim().replace(/\s+/g, ' ').toLowerCase()),
      ),
      f.category, f.label, f.language, f.steering, f.importance,
      f.prominent_repetition,
    ]),
  );
}
function reportPayload(r) {
  try {
    return typeof r?.payload === 'string' ? JSON.parse(r.payload) : r?.payload;
  } catch {
    return null;
  }
}
function reportBody(r, lang, market = '', uploadFilingUrl = '') {
  const de = lang === 'de',
    p = reportPayload(r);
  const active =
      r.stage !== r.status && ['queued', 'running'].includes(r.status),
    stage = active ? stateText(r.stage, lang) : '',
    metadata = `<p class="report-meta">${de ? 'Erstellt' : 'Created'}: ${esc(r.created_at)} · ${de ? 'Status' : 'Status'}: ${stateText(r.status, lang)}</p>`,
    status = `<p id="report-status" role="status">${stage}</p>`;
  if (!p || typeof p !== 'object' || Array.isArray(p) || p.version === 1 || p.version === '1') {
    const superseded = r.pipeline_version === 1 || p?.version === 1 || p?.version === '1';
    const reason = superseded
      ? (de ? 'Dieser Bericht wurde durch eine neuere Pipeline abgelöst.' : 'This report was superseded by a newer pipeline.')
      : (de ? 'Für diesen Lauf liegt kein bewertbarer Bericht vor.' : 'This run has no report that can be scored.');
    return `<div class="report-fragment">${metadata}${status}<p class="report-score"><strong>${de ? 'Bias-Score dieses Berichts nicht verfügbar.' : 'Bias score unavailable for this report.'}</strong> ${reason}</p>${r.error ? `<p>${esc(r.error)}</p>` : ''}</div>`;
  }

  const localized = (value) => reportText(value, lang),
    text = (value) => esc(localized(value)),
    keyText = (value) =>
      localized(value).trim().replace(/\s+/g, ' ').toLowerCase(),
    filings = reportItems(p.filings),
    coverage =
      p.coverage && typeof p.coverage === 'object' && !Array.isArray(p.coverage)
        ? p.coverage
        : null,
    count = (value) =>
      Number.isSafeInteger(value) && value >= 0 ? value : null,
    reviewed = count(coverage?.reviewed),
    total = count(coverage?.total),
    rejected = count(coverage?.rejected),
    reportId = encodeURIComponent(r.id || '');
  const seenEvidence = new Set(),
    renderEvidence = (items, target = 'what-changed') => {
    const unique = [];
    for (const item of Array.isArray(items) ? items : []) {
      if (
        !item ||
        typeof item !== 'object' ||
        !/^[a-f0-9]{64}$/.test(item.filingId || '') ||
        typeof item.quote !== 'string' ||
        !item.quote.trim()
      )
        continue;
      const sourceHash = reportSourceHash(p, item.filingId);
      if (!sourceHash) continue;
      const linked = { ...item, sourceHash };
      const key = JSON.stringify([
        target,
        item.filingId,
        sourceHash,
        item.anchor || '',
        item.quote,
      ]);
      if (seenEvidence.has(key)) continue;
      seenEvidence.add(key);
      unique.push(linked);
    }
    return evidence(unique, lang, reportId, target);
  };
  const paragraphs = (value, seen) => {
    const raw = localized(value),
      key = raw.trim().replace(/\s+/g, ' ').toLowerCase();
    if (!key || seen.has(key)) return '';
    seen.add(key);
    return `<p>${esc(raw)}</p>`;
  };
  const selected = filings.length
    ? `<p class="report-label">${de ? 'Ausgewählte Dokumente und Zeiträume' : 'Selected filings and periods'}</p><ul class="report-filings">${filings
        .map((f) => {
          const id =
              typeof f.id === 'string' && /^[a-f0-9]{64}$/.test(f.id)
                ? f.id
                : '',
            role =
              f.role === 'primary'
                ? de
                  ? 'Hauptdokument'
                  : 'Primary filing'
                : f.role === 'prior'
                  ? de
                    ? 'Vergleichsdokument'
                    : 'Prior filing'
                  : f.role === 'context'
                    ? de
                      ? 'Kontext'
                      : 'Context'
                    : '',
            sourceHash = reportSourceHash(p, id),
            label = [f.formType, f.title].filter(Boolean).map(esc).join(' · '),
            period = f.period || f.reportDate || f.filedAt || '—';
          return `<li>${role ? `<strong>${role}</strong> · ` : ''}${id && sourceHash && f.status !== 'unavailable' ? `<a href="/documents/${id}?report=${reportId}&amp;sourceHash=${sourceHash}&amp;lang=${lang}">${label || esc(f.id)}</a>` : label || esc(f.id)} · ${de ? 'Zeitraum' : 'Period'}: ${esc(period)}${f.status ? ` · ${stateText(f.status, lang)}` : ''}${f.error ? ` · ${esc(f.error)}` : ''}${f.coverage?.extractionGaps ? (de ? ' · Nicht alle Seiten waren lesbar.' : ' · Some pages could not be read.') : ''}</li>`;
        })
        .join('')}</ul>`
    : `<p class="report-label">${de ? 'Ausgewählte Dokumente: nicht verfügbar.' : 'Selected filings: unavailable.'}</p>`;
  const uploadFilingId = uploadFailureFiling(p),
    uploadFilings = r.status === 'unavailable' && market === 'DE'
      ? filings.filter((filing) => /^[a-f0-9]{64}$/.test(filing.id || '') && filing.id === uploadFilingId)
      : [],
    uploadControls = uploadFilings.map((filing) => {
      let registryLink = '';
      if (uploadFilingUrl) {
        try {
          registryLink = `<p><a href="${esc(checkedUrl(uploadFilingUrl, 'DE'))}" target="_blank" rel="noopener noreferrer">${de ? 'Veröffentlichung im Register (neuer Tab)' : 'Registry publication (new tab)'}</a></p>`;
        } catch {}
      }
      return `<details class="document-upload"><summary>${de ? 'Deutsches Original hochladen' : 'Upload German original'} · ${esc(filing.title || filing.id)}</summary>${registryLink}<p>${de ? 'Laden Sie das Original im Unternehmensregister herunter. Die Datei wird zunächst nur bereitgestellt; ein neuer Bericht startet erst nach Ihrer Bestätigung. PDF, HTML, XML oder TXT; maximal 25 MiB.' : 'Download the original from the German register. The file is staged only; a new report starts only after your confirmation. PDF, HTML, XML, or TXT; up to 25 MiB.'}</p><form data-filing-id="${filing.id}"><label>${de ? 'Dokument' : 'Document'} <input name="upload-file" type="file" accept=".pdf,.html,.htm,.xml,.txt"></label><label>${de ? 'Dokumentsprache' : 'Document language'} <select name="upload-language"><option value="de">Deutsch</option><option value="en">English</option></select></label><label><input name="confirm-upload" type="checkbox"> ${de ? 'Ich bestätige, dass dies das Original dieser Veröffentlichung ist.' : 'I confirm this is the original for this publication.'}</label><button id="stage-upload" type="button">${de ? 'Original bereitstellen' : 'Stage original'}</button><p role="status"></p><label><input id="confirm-staged-upload" type="checkbox" disabled> ${de ? 'Ich bestätige, dass das bereitgestellte Dokument beim neuen Bericht verwendet werden soll.' : 'I confirm the staged original should be used in a new report.'}</label><button id="retry-uploaded-report" type="button" disabled hidden>${de ? 'Bestätigen und neuen Bericht starten' : 'Confirm and run a new report'}</button></form></details>`;
    }).join('');
  let coverageText;
  if (reviewed !== null && total !== null) {
    coverageText = de
      ? `Abdeckung: ${reviewed} von ${total} Textabschnitten geprüft.`
      : `Coverage: ${reviewed} of ${total} passages reviewed.`;
  } else {
    coverageText = de
      ? 'Abdeckungsdaten sind in diesem älteren Bericht nicht verfügbar.'
      : 'Coverage information is not available in this legacy report.';
  }
  if (coverage?.complete === false)
    coverageText += de
      ? ' Die Vollständigkeit des Dokuments wurde nicht validiert.'
      : ' Full-document completeness has not been validated.';
  else if (coverage?.complete === true)
    coverageText += de
      ? ' Die Abdeckung ist als vollständig markiert.'
      : ' Coverage is marked complete.';
  if (rejected > 0)
    coverageText += de
      ? ` Zurückgewiesene Elemente: ${rejected}.`
      : ` Rejected items: ${rejected}.`;

  const score = preliminaryScore(p),
    scoreUnavailableReason = p.scoreGate === 'preprocessing-unavailable'
      ? de
        ? 'Der Abruf, die Extraktion, die erforderliche Übersetzung oder die Sentimentklassifizierung ist vor der Bias-Prüfung fehlgeschlagen.'
        : 'Required retrieval, extraction, translation, or sentiment classification failed before bias review.'
      : p.scoreGate === 'no-reviewed-content'
        ? de
          ? 'Es wurde kein auswertbares Material geprüft.'
          : 'No reviewable material was analyzed.'
        : p.scoreGate === 'rejected-output'
          ? de
            ? 'Score-relevante Modellausgaben haben die Quellenvalidierung nicht bestanden.'
            : 'Score-relevant model output did not pass source validation.'
          : coverage?.complete === false
            ? de
              ? 'Die Prüfungsabdeckung ist unvollständig.'
              : 'Review coverage is incomplete.'
            : de
              ? 'Der Grund ist in diesem älteren Bericht nicht dokumentiert.'
              : 'The reason is not recorded in this legacy report.',
    overallScoreMarkup = score !== null
      ? `<p class="report-score"><strong>${de ? 'Vorläufiger Bias-Gesamtscore dieses Berichts' : 'Overall bias score for this report (preliminary)'}: ${score}/100.</strong> ${de ? 'Er gilt nur für das geprüfte Material, nicht für das gesamte Unternehmen.' : 'It applies only to reviewed material, not the company as a whole.'}</p>`
      : `<p class="report-score"><strong>${de ? 'Bias-Score dieses Berichts nicht verfügbar.' : 'Bias score unavailable for this report.'}</strong> ${scoreUnavailableReason}</p>`,
    reviewWarning = p.reviewMethod === 'manual'
      ? de
        ? 'Die manuelle Prüfung kann Bias übersehen oder Offenlegungen falsch einordnen.'
        : 'Manual review may miss bias or misinterpret disclosures.'
      : de
        ? 'Die automatische Prüfung kann Bias übersehen oder Offenlegungen falsch einordnen.'
        : 'Automated review may miss bias or misinterpret disclosures.',
    scoreMarkup =
      score !== null
        ? `<p class="report-score"><strong>${de ? 'Vorläufiger Bias-Score für das erfasste Material' : 'Preliminary bias score for covered material'}: ${score}/100.</strong> ${de ? '100 bedeutet am wenigsten erkannten Bias, 0 am meisten. ' : '100 means least detected bias; 0 means most. '}${reviewWarning} ${de ? 'Der Score gilt nur für das erfasste Material; er bestätigt weder Richtigkeit noch Vollständigkeit der Unterlagen, ist kein unternehmensweiter Score und keine Anlageberatung.' : "This score applies only to covered material; it does not verify the filings' accuracy or completeness, is not a company-wide score, and is not investment advice."}</p>`
         : `<p class="report-score">${de ? 'Bias-Score nicht verfügbar' : 'Bias score unavailable'}: ${
             scoreUnavailableReason
            }</p>`;
  const illustrativeSentiment = hasIllustrativeSentiment(p);
  const sentimentCopy = {
      title: de ? 'Sentiment der Textstellen' : 'Passage sentiment',
      explanation: illustrativeSentiment
        ? de
          ? 'Diese Sentimentbeispiele sind illustrativ und manuell vorbereitet; es wurden keine Modelle ausgeführt. Sentiment bestimmt weder Bias-Befunde noch den Score.'
          : 'These sentiment examples are illustrative and manually prepared; no models were run. Sentiment does not decide bias findings or the score.'
        : de
          ? 'Das lokale Sentiment diente als Hinweis für die Untersuchung; es hat weder Bias-Befunde noch den Score bestimmt.'
          : 'Local sentiment guided investigation only; it did not decide bias findings or the score.',
      unavailable: de
        ? 'Für diesen Bericht liegt kein freigegebenes Passage-Sentiment vor.'
        : 'No passage-sentiment result is available for this report.',
      coverage: de ? 'Abdeckung' : 'Coverage',
      positive: de ? 'positiv' : 'positive',
      negative: de ? 'negativ' : 'negative',
      neutral: de ? 'neutral' : 'neutral',
      english: de ? 'Englische Wiedergabe' : 'English rendering',
    },
    illustrativeSentimentItems = illustrativeSentiment
      ? reportItems(p.sentimentExamples.passages).flatMap((passage) => {
          const item = reportItems(passage.evidence).find(
            (evidence) => evidence.filingId === p.sentimentExamples.filingId,
          );
          const sourceHash = item && reportSourceHash(p, item.filingId),
            label = passage.sentiment?.label,
            probabilities = passage.sentiment?.scores;
          if (
            !item ||
            !sourceHash ||
            !['positive', 'negative', 'neutral'].includes(label) ||
            !['positive', 'negative', 'neutral'].every((key) =>
              Number.isFinite(probabilities?.[key]) && probabilities[key] >= 0 && probabilities[key] <= 1)
          )
            return [];
          const shownLabel = de
              ? ({ positive: 'Positiv', negative: 'Negativ', neutral: 'Neutral' }[label])
              : label[0].toUpperCase() + label.slice(1),
            shownProbabilities = ['positive', 'negative', 'neutral']
              .map((key) => `${sentimentCopy[key]} ${Number(probabilities[key].toFixed(3))}`)
              .join(' · ');
          return [`<li><p>${de ? 'Illustratives Beispiel' : 'Illustrative example'} · ${de ? 'Label' : 'Label'}: ${shownLabel} · ${de ? 'Wahrscheinlichkeiten' : 'Probabilities'}: ${shownProbabilities}</p>${renderEvidence([{ ...item, sourceHash }], 'bias-review')}${passage.translation ? `<p>${sentimentCopy.english}: ${esc(passage.translation)}</p>` : ''}</li>`];
        })
      : [],
    sentimentItems = p.preprocessing?.status === 'ready'
      ? filings.flatMap((filing) => {
          const sentiment = filing.sentiment,
            c = sentiment?.coverage;
          if (!c || !['total', 'positive', 'negative', 'neutral'].every((key) => count(c[key]) !== null)) return [];
          const examples = [],
            seen = new Set();
          for (const item of reportItems(sentiment.examples)) {
            const label = item.label,
              sourceEvidence = item.evidence,
              probabilities = item.probabilities;
            if (
              !['positive', 'negative', 'neutral'].includes(label) ||
              seen.has(label) ||
              sourceEvidence?.filingId !== filing.id ||
              typeof sourceEvidence.quote !== 'string' ||
              !sourceEvidence.quote.trim() ||
              !['positive', 'negative', 'neutral'].every((key) =>
                Number.isFinite(probabilities?.[key]) && probabilities[key] >= 0 && probabilities[key] <= 1)
            ) continue;
            const sourceHash = reportSourceHash(p, filing.id);
            if (!sourceHash) continue;
            seen.add(label);
            examples.push({ label, probabilities, sourceEvidence, sourceHash, english: filing.source?.language === 'de' ? item.english : '' });
          }
          const heading = [filing.formType, filing.title].filter(Boolean).map(esc).join(' · ');
          return [`<li><strong>${heading || esc(filing.id)}</strong><p>${sentimentCopy.coverage}: ${count(c.total)}; ${sentimentCopy.positive}: ${count(c.positive)}, ${sentimentCopy.negative}: ${count(c.negative)}, ${sentimentCopy.neutral}: ${count(c.neutral)}.</p>${examples.map((item) => {
            const label = de
                ? ({ positive: 'Positiv', negative: 'Negativ', neutral: 'Neutral' }[item.label])
                : item.label[0].toUpperCase() + item.label.slice(1),
              probabilities = ['positive', 'negative', 'neutral']
                .map((key) => `${sentimentCopy[key]} ${Number(item.probabilities[key].toFixed(3))}`)
                .join(' · ');
            return `<p>${de ? 'Label' : 'Label'}: ${label} · ${de ? 'Wahrscheinlichkeiten' : 'Probabilities'}: ${probabilities}</p>${renderEvidence([{ ...item.sourceEvidence, sourceHash: item.sourceHash }], 'bias-review')}${item.english ? `<p>${sentimentCopy.english}: ${esc(item.english)}</p>` : ''}`;
          }).join('')}</li>`];
        })
      : [],
    passageSentiment = `<details class="passage-sentiment"><summary>${sentimentCopy.title}</summary><p>${sentimentCopy.explanation}</p>${sentimentItems.length || illustrativeSentimentItems.length ? `<ul>${[...sentimentItems, ...illustrativeSentimentItems].join('')}</ul>${illustrativeSentimentItems.length ? `<p>${de ? 'Abdeckung unvollständig; Beispiele sind nicht gemessen.' : 'Coverage is incomplete; examples are not measured.'}</p>` : ''}` : `<p>${sentimentCopy.unavailable}</p>`}</details>`;
  const whatText = new Set(),
    summary = deduplicate(p.summary, (x) => keyText(x.text)),
    changes = deduplicate(p.changes, (x) =>
      JSON.stringify([
        keyText(x.text),
        x.delta ?? '',
        x.unit ?? '',
        x.periods ?? '',
      ]),
    ),
    summaryHtml =
      summary
        .map(
          (x) =>
            `${paragraphs(x.text, whatText)}${renderEvidence(x.evidence)}`,
        )
        .join('') ||
      `<p>${de ? 'Zusammenfassung nicht verfügbar.' : 'Summary unavailable.'}</p>`,
    changeHtml =
      changes
        .map((x) => {
          const delta =
            x.delta !== undefined && x.delta !== null && x.delta !== ''
              ? `<p>${de ? 'Absolute Änderung' : 'Absolute change'}: ${esc(x.delta)} ${/^(%|percent|prozent)$/i.test(x.unit || '') ? (de ? 'Prozentpunkte' : 'percentage points') : esc(x.unit || '')}${x.periods ? ` (${esc(x.periods)})` : ''}</p>`
              : '';
          return `${paragraphs(x.text, whatText)}${delta}${renderEvidence(x.evidence)}`;
        })
        .join('') ||
      `<p>${de ? 'Keine validierten vergleichbaren Änderungen verfügbar.' : 'No validated comparable changes available.'}</p>`,
    findings = reportFindings(p),
    findingHtml = findings.length
      ? findings
          .map((f, i) => {
            const findingText = new Set();
            const label =
              f.label === 'supported finding'
                ? de
                  ? 'Belegter Befund'
                  : 'Supported finding'
                : de
                  ? 'Möglicher Anlass zur Sorge'
                  : 'Potential concern';
            return `<article id="finding-${i}"><h3>${text(f.title) || (de ? 'Befund' : 'Finding')}</h3><p>${label}</p>${paragraphs(f.explanation, findingText)}${paragraphs(f.uncertainty, findingText)}${f.language !== undefined || f.steering !== undefined || f.importance !== undefined ? `<p>${de ? 'Bewertungen (Sprache / Lenkung / finanzielle Bedeutung)' : 'Ratings (language / steering / financial importance)'}: ${esc(f.language ?? '—')} / ${esc(f.steering ?? '—')} / ${esc(f.importance ?? '—')}</p>` : ''}${renderEvidence(f.evidence, `finding-${i}`)}</article>`;
          })
          .join('')
      : `<p>${de ? 'Keine validierten Befunde. Dies belegt keine Neutralität.' : 'No validated findings. This does not establish neutrality.'}</p>`;
  const categories = {
    liquidity: de ? 'Liquidität und Verpflichtungen' : 'Liquidity and obligations',
    leverage: de ? 'Verschuldung' : 'Debt and leverage',
    cash_flow: de ? 'Cashflow' : 'Cash flow',
    market_exposure: de ? 'Marktrisiken' : 'Market exposure',
  };
  const risks = deduplicate(p.risks, (x) =>
      JSON.stringify([
        x.category || '',
        keyText(x.text),
        keyText(x.definition),
        x.value ?? '',
        x.unit ?? '',
        x.period ?? '',
      ]),
    ),
    unavailable = [],
    riskHtml = Object.entries(categories)
      .map(([category, label]) => {
        const entries = risks.filter((x) => x.category === category);
        if (!entries.length) {
          unavailable.push(label);
          return '';
        }
        const entryText = new Set();
        return `<article class="report-risk-category"><h3>${label}</h3>${entries
          .map((x) => {
            const values = [
              [de ? 'Wert' : 'Value', x.value],
              [de ? 'Einheit' : 'Unit', x.unit],
              [de ? 'Zeitraum' : 'Period', x.period],
            ].filter(([, value]) => value !== undefined && value !== null && value !== '');
            const labeledValues = values.length
              ? `<p>${values.map(([label, value]) => `${label}: ${esc(localized(value))}`).join(' · ')}</p>`
              : '';
            return `${paragraphs(x.text, entryText)}${labeledValues}${paragraphs(x.definition, entryText)}${renderEvidence(x.evidence, 'financial-risk')}`;
          })
          .join('')}</article>`;
      })
      .join('');
  const unavailableHtml = unavailable.length
    ? `<p class="report-unavailable">${de ? 'Nicht verfügbare Kategorien' : 'Unavailable categories'}: ${unavailable.join('; ')}.</p>`
    : '';
  return `<div class="report-fragment">${metadata}${status}${overallScoreMarkup}${selected}<p class="report-coverage">${esc(coverageText)}</p>${p.limits ? `<p class="muted">${text(p.limits)}</p>` : ''}${r.error ? `<p>${esc(r.error)}</p>` : ''}${uploadControls}
  <section id="what-changed" aria-labelledby="what-changed-title"><h2 id="what-changed-title">${de ? 'Was hat sich geändert?' : 'What changed'}</h2>${summaryHtml}${changeHtml}</section>
   <section id="bias-review" aria-labelledby="bias-review-title"><h2 id="bias-review-title">${de ? 'Bias-Prüfung' : 'Bias review'}</h2>${scoreMarkup}${passageSentiment}<p><a href="https://github.com/423F26/project1/blob/main/docs/BIAS.md#score-design">${de ? 'Formel und Beispiele' : 'Scoring formula and examples'}</a></p>${findingHtml}</section>
  <section id="financial-risk" aria-labelledby="financial-risk-title"><h2 id="financial-risk-title">${de ? 'Finanzielles Risikoprofil' : 'Financial risk profile'}</h2>${riskHtml}${unavailableHtml}</section></div>`;
}
function preliminaryScore(payload) {
  return payload?.version !== 1 && payload?.version !== '1' &&
    (payload?.version !== 2 || payload.preprocessing?.status === 'ready' ||
      (payload.reviewMethod === 'manual' && payload.preprocessing?.status === 'illustrative')) &&
    payload?.scoreGate === 'preliminary' &&
    payload.coverage?.reviewed > 0 &&
    Number.isInteger(payload.score) && payload.score >= 0 && payload.score <= 100
    ? payload.score
    : null;
}
async function handleCompanyRequest({
  request,
  response,
  url,
  options,
  catalog,
  reply,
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
      const reportId = url.searchParams.get('report');
      if (reportId && !uuidPattern.test(reportId)) return send(400, 'Invalid report selection.\n');
      const selectedReport = reportId ? catalog.report(reportId) : catalog.latestReport(c.id);
      if (reportId && selectedReport?.company_id !== c.id)
        return send(404, 'Report not found for this company.\n');
      const failedFilingId = c.market === 'DE' && selectedReport?.status === 'unavailable'
        ? uploadFailureFiling(reportPayload(selectedReport))
        : null;
      const retrySelection = failedFilingId
        ? {
            primaryId: selectedReport.primary_id,
            priorId: selectedReport.prior_id || '',
            additionalIds: JSON.parse(selectedReport.filing_ids).filter((id) =>
              id !== selectedReport.primary_id && id !== selectedReport.prior_id),
          }
        : null;
      const selection = url.searchParams.has('state')
        ? selectionFor(catalog, c.id, url.searchParams.get('state'))
        : retrySelection || catalog.defaultReportSelection(c.id);
      const available = new Map(c.filings.map((f) => [f.id, f]));
      for (const id of [selection.primaryId, selection.priorId, ...selection.additionalIds].filter(Boolean)) {
        const filing = catalog.filing(id);
        if (filing?.company_id === c.id) available.set(id, filing);
      }
      const opts = (selected) =>
        [...available.values()]
          .map(
            (f) =>
              `<option value="${f.id}" data-filed-at="${esc(f.filed_at)}" data-report-date="${esc(f.report_date)}" data-form-type="${esc(f.form_type)}"${f.id === selected ? ' selected' : ''}>${esc(f.form_type)} · ${esc(f.title)} · ${esc(f.report_date || f.filed_at || '—')}</option>`,
          )
          .join('');
      const historyLink = (id) => esc(new URLSearchParams({ lang, report: id, state: JSON.stringify(selection) }));
      const history = c.reports.length || reportOffset
        ? `<section><h2>${de ? 'Gespeicherte Berichte' : 'Saved reports'}</h2><ul>${c.reports.map((report) => `<li><a data-keep-selection href="?${historyLink(report.id)}">${esc(report.created_at)}</a> · ${stateText(report.status, lang)}</li>`).join('')}</ul>${[reportOffset ? Math.max(0, reportOffset - 20) : null, reportOffset + 20 < c.reportTotal ? reportOffset + 20 : null].map((next, i) => next === null ? '' : `<a data-keep-selection href="?${esc(new URLSearchParams({lang, ...(selectedReport ? { report: selectedReport.id } : {}), reportOffset: next, state: JSON.stringify(selection)}))}">${i ? (de ? 'Ältere Berichte' : 'Older reports') : (de ? 'Neuere Berichte' : 'Newer reports')}</a>`).join(' ')}</section>`
        : '';
      const report = selectedReport
        ? reportBody(selectedReport, lang, c.market, failedFilingId ? catalog.filing(failedFilingId)?.url : '')
        : `<p>${de ? 'Noch kein gespeicherter Bericht. Ein Bias-Score ist erst nach einem Bericht verfügbar.' : 'No saved report yet. A bias score is unavailable until a report has been run.'}</p>`,
        contextOptions = [...available.values()].map((f) =>
          `<li><label><input type="checkbox" name="context" value="${f.id}"${selection.additionalIds.includes(f.id) ? ' checked' : ''}> ${esc(f.form_type)} · ${esc(f.title)} · ${esc(f.report_date || f.filed_at || '—')}</label></li>`,
        ).join('');
      const usIdentity = c.market === 'US'
        ? [c.ticker, /^\d{10}$/.test(c.identity) ? `CIK ${c.identity}` : ''].filter(Boolean).map(esc).join(' · ')
        : '';
      const body = `<h1>${esc(c.name)}</h1><p class="muted">${c.market === 'US' ? `${de ? 'Vereinigte Staaten' : 'United States'}${usIdentity ? ` · ${usIdentity}` : ''}` : de ? 'Deutschland' : 'Germany'}</p>${report}${history}<section><h2>${de ? 'Bericht manuell starten' : 'Run report manually'}</h2><div class="controls"><label>${de ? 'Hauptdokument' : 'Primary filing'}<select id="primary"><option value="">${de ? 'Auswählen' : 'Choose filing'}</option>${opts(selection.primaryId)}</select></label><label>${de ? 'Vergleich bestätigen oder weglassen' : 'Confirm or omit prior filing'}<select id="prior"${selection.primaryId ? '' : ' disabled'}><option value="">${de ? 'Kein Vergleich' : 'No comparison'}</option>${opts(selection.priorId)}</select></label></div><p>${de ? 'Wählen Sie das Hauptdokument und optional einen Vergleichszeitraum. Ein passender früherer Bericht kann vorgeschlagen werden.' : 'Choose a primary filing and optionally a prior period for comparison. A matching earlier filing may be suggested.'}</p><fieldset><legend>${de ? 'Optionale Kontextdokumente' : 'Optional context filings'}</legend><ul class="company-filings">${contextOptions}</ul></fieldset><div class="report-actions"><button id="run" class="primary-action">${de ? 'Auswahl bestätigen und Bericht starten' : 'Confirm selection and run report'}</button></div><p id="status" role="status"></p><a id="new-report-link" hidden>${de ? 'Bericht öffnen' : 'Open report'}</a></section>`;
      const p = page(
        c.name,
        c.id.startsWith('us-local-') || c.identity.startsWith('local-fictional:')
          ? body.replace('<button id="run" class="primary-action">', '<button id="run" class="primary-action" disabled>')
          : body,
        { lang, id: c.id, selection, reportId: selectedReport?.id, reportStatus: selectedReport?.status, labels: Object.fromEntries(Object.entries(states).map(([key, labels]) => [key, labels[de ? 1 : 0]])) },
        companyScript,
      );
      return send(200, p.html, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': p.csp,
      });
    }
    const report = /^\/(api\/report-runs|reports)\/([a-f0-9-]{36})$/.exec(path);
    if (report) {
      const legacy = report[1] === 'reports';
      const r = legacy || url.searchParams.get('status') === '1'
        ? catalog.reportStatus(report[2])
        : catalog.report(report[2]);
      if (!r) return send(404, 'Report not found.\n');
      if (legacy) return send(302, '', {
        location: `/companies/${r.company_id}?${new URLSearchParams({report: r.id, lang})}`,
      });
      if (url.searchParams.get('render') === '1')
        return sendJson(200, { html: reportBody(r, lang) });
      const payload = reportPayload(r);
      if (payload?.version === 1 || payload?.version === '1')
        return sendJson(200, { ...r, payload: null, superseded: true });
      if (payload?.score != null) payload.score = preliminaryScore(payload);
      return sendJson(200, { ...r, payload: payload || null });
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
      const sourceBytes = readFileSync(source),
        rid = url.searchParams.get('report'),
        run = uuidPattern.test(rid || '') ? catalog.report(rid) : null,
        r = run?.company_id === f.company_id ? run : null,
        payload = reportPayload(r),
        provenance = JSON.parse(d.provenance),
        requestedHash = url.searchParams.get('sourceHash'),
        exactEvidence = url.searchParams.has('anchor') || url.searchParams.has('evidence');
      if (requestedHash || exactEvidence) {
        const reportSource = reportItems(payload?.filings).find((filing) => filing.id === f.id)?.source;
        if (
          !/^[a-f0-9]{64}$/.test(requestedHash || '') ||
          requestedHash !== reportSource?.sha256 ||
          requestedHash !== provenance.sha256 ||
          !['en', 'de'].includes(reportSource.language) ||
          reportSource.language !== provenance.language ||
          requestedHash !== createHash('sha256').update(sourceBytes).digest('hex')
        )
          return send(410, 'Evidence source changed or unavailable.\n');
      }
      if (document[2]) {
        if (d.kind === 'pdf')
          return send(200, sourceBytes, {
            'content-type': 'application/pdf',
            'content-security-policy':
              "default-src 'none'; frame-ancestors 'self'",
          });
        let content = sourceBytes.toString('utf8');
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
      let anchors = [];
      try {
        anchors = JSON.parse(
          readFileSync(join(root, 'library', `${f.id}.anchors.json`), 'utf8'),
        );
      } catch {}
      const entries = [];
      const evidencePayload = requestedHash ? payload : null;
      for (const key of ['summary', 'changes', 'findings', 'risks'])
        for (const [i, item] of (key === 'findings' ? reportFindings(evidencePayload) : reportItems(evidencePayload?.[key])).entries())
          for (const e of Array.isArray(item.evidence) ? item.evidence : [])
            if (e?.filingId === f.id && typeof e.quote === 'string' && reportSourceHash(payload, f.id))
              entries.push({
                ...e,
                sourceHash: reportSourceHash(payload, f.id),
                explanation: reportText(item.explanation || item.text, lang),
                target:
                  key === 'findings'
                    ? `finding-${i}`
                    : key === 'risks'
                      ? 'financial-risk'
                      : 'what-changed',
              });
      if (evidencePayload?.preprocessing?.status === 'ready')
        for (const filing of reportItems(evidencePayload.filings).filter((item) => item.id === f.id))
          for (const example of reportItems(filing.sentiment?.examples))
            if (
              example.evidence?.filingId === f.id &&
              typeof example.evidence.quote === 'string' &&
              reportSourceHash(payload, f.id)
            )
              entries.push({
                ...example.evidence,
                sourceHash: reportSourceHash(payload, f.id),
                explanation: de ? 'Sentiment der Textstelle' : 'Passage sentiment',
                target: 'bias-review',
              });
      if (hasIllustrativeSentiment(evidencePayload) && payload.sentimentExamples.filingId === f.id)
        for (const passage of reportItems(payload.sentimentExamples.passages)) {
          const item = reportItems(passage.evidence).find((e) => e.filingId === f.id);
          if (item && typeof item.quote === 'string')
            entries.push({
              ...item, sourceHash: requestedHash, target: 'bias-review',
              explanation: de ? 'Illustratives Sentimentbeispiel' : 'Illustrative sentiment example',
            });
        }
      const normalizeQuote = (text) => text.replace(/\s+/gu, ' ').trim();
      const anchorTexts = new Map(reportItems(anchors).filter((a) => typeof a.text === 'string')
        .map((a) => [a.id, normalizeQuote(a.text)]));
      const matchedEntries = entries.filter((e) => normalizeQuote(e.quote) && anchorTexts.get(e.anchor)?.includes(normalizeQuote(e.quote)));
      for (const e of matchedEntries) e.evidenceKey = evidenceKey(e.target, e);
      if (exactEvidence && !matchedEntries.some((e) =>
        e.anchor === url.searchParams.get('anchor') &&
        e.evidenceKey === url.searchParams.get('evidence')))
        return send(410, 'Evidence not found in this source.\n');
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
          )}<div class="document-layout"><div id="viewer" role="region" aria-label="${de ? 'Dokument' : 'Document'}" tabindex="0"></div><aside><h2>${de ? 'Belege und Erläuterungen' : 'Evidence and explanations'}</h2><p id="status" role="status"></p>${matchedEntries.map((e, i) => `<article><button data-evidence="${i}">${esc(e.reference || e.anchor)}</button><blockquote>${esc(e.quote)}</blockquote><p>${esc(e.explanation)}</p><a href="/companies/${f.company_id}?report=${r.id}&amp;lang=${lang}#${e.target}">${de ? 'Zum Befund' : 'Back to finding'}</a></article>`).join('')}</aside></div>`,
        { lang, kind: d.kind, id: f.id, anchors, entries: matchedEntries, reportId: r?.id || '', sourceHash: requestedHash || '' },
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
