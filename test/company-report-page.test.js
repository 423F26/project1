'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server');
const { openAnalysisStore } = require('../src/analysis-store');
const { companyId } = require('../src/company-store');
const { reportBody } = require('../src/company-pages');

const cik = '0000320193';

test('company report shows an overall report score or a clear unavailable reason', () => {
  const base = {
    version: 2,
    preprocessing: { status: 'ready' },
    coverage: { reviewed: 2, total: 4, complete: false },
    filings: [{ id: 'a'.repeat(64), title: 'Filing', role: 'primary', source: { sha256: 'b'.repeat(64) } }],
    summary: [], changes: [], findings: [], risks: [],
    limits: { en: 'The report covers the selected passages.', de: 'Der Bericht umfasst die ausgewählten Textstellen.' },
    scoreGate: 'preliminary',
    score: 73,
  };
  for (const [language, scoreText, unavailableText, failureText] of [
    ['en', 'Preliminary bias score for covered material: 73/100.', 'Bias score unavailable for this report.', 'Required retrieval, extraction, translation, or sentiment classification failed before bias review.'],
    ['de', 'Vorläufiger Bias-Score für das erfasste Material: 73/100.', 'Bias-Score dieses Berichts nicht verfügbar.', 'Der Abruf, die Extraktion, die erforderliche Übersetzung oder die Sentimentklassifizierung ist vor der Bias-Prüfung fehlgeschlagen.'],
  ]) {
    const available = reportBody({ status: 'partial', payload: base }, language, 'US');
    assert.ok(available.includes(scoreText));
    assert.ok(available.includes(language === 'de'
      ? 'Abdeckung: 2 von 4 Textabschnitten geprüft.'
      : 'Coverage: 2 of 4 passages reviewed.'));
    assert.ok(available.includes(language === 'de'
      ? 'keine Anlageberatung'
      : 'not investment advice'));
    const biasStart = available.indexOf('<section id="bias-review"'),
      figuresStart = available.indexOf('<section id="what-changed"'),
      measuresStart = available.indexOf('<section id="financial-risk"'),
      contextStart = available.indexOf('<aside class="report-context">'),
      contextEnd = available.indexOf('</aside>', contextStart),
      context = available.slice(contextStart, contextEnd),
      coverageText = language === 'de'
        ? 'Abdeckung: 2 von 4 Textabschnitten geprüft.'
        : 'Coverage: 2 of 4 passages reviewed.';
    assert.ok(available.includes(language === 'de' ? 'Bericht zur Einreichung' : 'Filing report'));
    assert.ok(context.includes(coverageText));
    assert.ok(context.includes(language === 'de' ? 'Hauptdokument' : 'Primary filing'));
    assert.ok(context.includes(language === 'de' ? 'Grenzen der Prüfung' : 'Review limits'));
    assert.ok(
      biasStart < available.indexOf(scoreText) &&
        available.indexOf(scoreText) < figuresStart &&
        figuresStart < measuresStart &&
        measuresStart < contextStart,
    );
    const unavailable = reportBody({
      status: 'unavailable',
      payload: {
        ...base,
        preprocessing: { status: 'unavailable' },
        scoreGate: 'preprocessing-unavailable',
        score: null,
        coverage: { reviewed: 0, total: 4, complete: false },
      },
    }, language, 'US');
    assert.ok(unavailable.includes(unavailableText));
    assert.ok(unavailable.includes(failureText));
    assert.doesNotMatch(unavailable, /Overall bias score for this report \(preliminary\): 73\/100/);
  }
});

test('report discloses only ready passage sentiment with one exact-source example per label in both languages', () => {
  const filingId = 'a'.repeat(64),
    sourceHash = 'b'.repeat(64),
    report = {
      id: '12345678-1234-1234-1234-123456789abc',
      status: 'partial',
      payload: {
        preprocessing: { status: 'ready' },
        coverage: { reviewed: 1, total: 1, complete: false },
        filings: [{
          id: filingId,
          title: 'Jahresbericht',
          formType: 'ANNUAL',
          source: { language: 'de', sha256: sourceHash },
          sentiment: {
            coverage: { total: 3, positive: 1, negative: 1, neutral: 1 },
            examples: [
              { label: 'positive', probabilities: { positive: 0.91, negative: 0.03, neutral: 0.06 }, evidence: { filingId, anchor: 'p-1-0', quote: 'Der Umsatz stieg.', reference: 'Seite 1' }, english: 'Revenue increased.' },
              { label: 'positive', probabilities: { positive: 0.8, negative: 0.1, neutral: 0.1 }, evidence: { filingId, anchor: 'p-1-2', quote: 'Noch ein Beispiel.' }, english: 'Another example.' },
              { label: 'negative', probabilities: { positive: 0.1, negative: 0.8, neutral: 0.1 }, evidence: { filingId, anchor: 'p-2-0', quote: 'Ein Rückgang.' }, english: 'A decline.' },
              { label: 'neutral', probabilities: { positive: 0.2, negative: 0.2, neutral: 0.6 }, evidence: { filingId, anchor: 'p-3-0', quote: 'Der Bericht ist datiert.' }, english: 'The report is dated.' },
            ],
          },
        }],
        summary: [], changes: [], findings: [], risks: [],
      },
    };

  for (const [language, label, explanation, english] of [
    ['en', 'Positive', 'Local sentiment guided investigation only; it did not decide bias findings or the score.', 'English rendering: Revenue increased.'],
    ['de', 'Positiv', 'Das lokale Sentiment diente als Hinweis für die Untersuchung; es hat weder Bias-Befunde noch den Score bestimmt.', 'Englische Wiedergabe: Revenue increased.'],
  ]) {
    const html = reportBody(report, language, 'DE');
    assert.ok(html.includes(`<summary>${language === 'de' ? 'Sentiment der Textstellen' : 'Passage sentiment'}</summary>`));
    assert.match(html, new RegExp(explanation));
    assert.match(html, new RegExp(`Coverage: 3; positive: 1, negative: 1, neutral: 1|Abdeckung: 3; positiv: 1, negativ: 1, neutral: 1`));
    assert.equal((html.match(new RegExp(`Label: ${label}|Label: ${label}`, 'g')) || []).length, 1);
    assert.ok(html.includes(english));
    assert.ok(html.includes(`sourceHash=${sourceHash}`));
    assert.match(html, /positive 0\.91 · negative 0\.03 · neutral 0\.06|positiv 0\.91 · negativ 0\.03 · neutral 0\.06/);
    assert.ok(html.indexOf('<section id="bias-review"') < html.indexOf('<details class="passage-sentiment">'));
    assert.ok(html.indexOf('<details class="passage-sentiment">') < html.indexOf('<section id="financial-risk"'));
  }
  const blocked = reportBody({ ...report, payload: { ...report.payload, preprocessing: { status: 'failed' } } }, 'en', 'DE');
  assert.match(blocked, /No passage-sentiment result is available/);
  assert.doesNotMatch(blocked, /Revenue increased\./);
});

test('diagnosed German retrieval or extraction failures offer an upload and ask for source language', () => {
  const filingId = 'a'.repeat(64),
    report = (status, stage, reasonCode, market = 'DE') => ({
      id: '12345678-1234-1234-1234-123456789abc',
      status,
      error: 'Retrieval failed.',
      payload: {
        preprocessing: {
          status: 'unavailable',
          diagnostic: { stage, reasonCode, filingId, message: 'Retrieval failed.' },
        },
        filings: [{ id: filingId, title: 'Jahresbericht', market, status: 'unavailable' }],
      },
    });
  const retrieval = reportBody(report('unavailable', 'retrieving', 'source_unavailable'), 'en', 'DE');
  assert.match(retrieval, /Upload German original/);
  assert.match(retrieval, /Document language/);
  assert.match(retrieval, /<option value="de">Deutsch<\/option>/);
  assert.match(reportBody(report('unavailable', 'extracting', 'extraction_failed'), 'de', 'DE'), /Deutsches Original hochladen/);
  assert.doesNotMatch(reportBody(report('unavailable', 'reviewing', 'review_failed'), 'en', 'DE'), /stage-upload/);
  assert.doesNotMatch(reportBody(report('partial', 'retrieving', 'source_unavailable'), 'en', 'DE'), /stage-upload/);
  assert.doesNotMatch(reportBody(report('unavailable', 'retrieving', 'source_unavailable', 'US'), 'en', 'US'), /stage-upload/);
});

test('a German original is staged first and only a confirmed action starts a report with its upload id', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'company-report-upload-')),
    store = openAnalysisStore(join(directory, 'analysis.sqlite'));
  try {
    const saved = store.catalog.saveSearch({
        market: 'DE',
        filings: [{
          company: 'Beispiel GmbH',
          information: 'Jahresabschluss zum 31.12.2025',
          title: 'Jahresabschluss',
          date: '2026-03-01',
          url: 'https://www.unternehmensregister.de/de/publication?payload=2025',
        }],
      }),
      filingId = saved.filings[0].filingId,
      companyId = saved.filings[0].companyId,
      failed = store.catalog.enqueueReport({ companyId, primaryId: filingId });
    store.catalog.saveSearch({
      market: 'DE',
      filings: [{
        company: 'Beispiel GmbH',
        information: 'Jahresabschluss zum 31.12.2026',
        title: 'Jahresabschluss',
        date: '2027-03-01',
        url: 'https://www.unternehmensregister.de/de/publication?payload=2026',
      }],
    });
    assert.notEqual(store.catalog.defaultReportSelection(companyId).primaryId, filingId);
    const db = new DatabaseSync(join(directory, 'analysis.sqlite'));
    db.prepare('UPDATE report_runs SET status=?,stage=?,error=?,payload=? WHERE id=?').run(
      'unavailable',
      'finished',
      'German registry extraction failed.',
      JSON.stringify({
        preprocessing: {
          status: 'unavailable',
          diagnostic: {
            stage: 'extracting',
            filingId,
            reasonCode: 'extraction_failed',
            message: 'German registry extraction failed.',
          },
        },
        filings: [{
          id: filingId,
          formType: 'ANNUAL',
          title: 'Jahresabschluss',
          role: 'primary',
          market: 'DE',
          status: 'unavailable',
        }],
      }),
      failed.id,
    );
    db.close();
    const server = createServer({
      tls: {},
      allowedHosts: new Set(['localhost']),
      rateLimit: 100,
      html: readFileSync(require.resolve('../public/index.html'), 'utf8'),
      analysisStore: store,
      analysisDataDir: directory,
    });
    const response = await request(server, `/companies/${companyId}?report=${failed.id}&lang=de`);
    assert.match(response.body, /href="https:\/\/www\.unternehmensregister\.de\/de\/publication\?payload=2025"[^>]*>Veröffentlichung im Register/);
    const { JSDOM } = require('jsdom'),
      dom = new JSDOM(response.body, {
        url: `https://localhost/companies/${companyId}?report=${failed.id}&lang=de`,
        runScripts: 'outside-only',
      });
    t.after(() => dom.window.close());
    const calls = [],
      uploadId = '12345678-1234-1234-1234-123456789abc',
      newReportId = '87654321-4321-4321-4321-cba987654321';
    dom.window.setTimeout = () => 0;
    dom.window.fetch = async (url, options = {}) => {
      calls.push({ url, options });
      return url.includes('/upload')
        ? { ok: true, json: async () => ({ uploadId }) }
        : { ok: true, json: async () => ({ id: newReportId, status: 'queued' }) };
    };
    dom.window.eval(dom.window.document.querySelector('script').textContent);
    const form = dom.window.document.querySelector('.document-upload form'),
      fileInput = form.querySelector('[name="upload-file"]'),
      file = new dom.window.File(['original document'], 'original.pdf', { type: 'application/pdf' });
    Object.defineProperty(fileInput, 'files', { configurable: true, value: [file] });
    form.querySelector('[name="confirm-upload"]').checked = true;
    form.querySelector('#stage-upload').click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, new RegExp(`/api/report-runs/${failed.id}/upload\\?filingId=${filingId}&filename=original.pdf&language=de`));
    assert.equal(calls[0].options.body, file);
    assert.equal(form.querySelector('#retry-uploaded-report').hidden, false);
    assert.equal(form.querySelector('#retry-uploaded-report').disabled, true);

    const confirmation = form.querySelector('#confirm-staged-upload');
    confirmation.checked = true;
    confirmation.dispatchEvent(new dom.window.Event('change'));
    form.querySelector('#retry-uploaded-report').click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, '/api/report-runs');
    assert.deepEqual(JSON.parse(calls[1].options.body), {
      companyId,
      primaryId: filingId,
      priorId: '',
      additionalIds: [],
      failedRunId: failed.id,
      uploadIds: { [filingId]: uploadId },
    });
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

function filing(year, entityCik = cik, form = '10-K', sequence = '000001') {
  return {
    market: 'US',
    cik: entityCik,
    accession: `${entityCik}-${year.slice(2)}-${sequence}`,
    url: `https://www.sec.gov/Archives/edgar/data/${Number(entityCik)}/${entityCik}${year.slice(2)}${sequence}/report.htm`,
    title: `${entityCik === cik ? 'Apple Inc.' : 'Sparse Filings Inc.'} ${year} ${form} filing`,
    form,
    filingDate: `${year}-11-01`,
    reportDate: `${year}-09-30`,
  };
}

function request(server, url) {
  return new Promise((resolve) => {
    const input = new EventEmitter();
    Object.assign(input, {
      method: 'GET',
      url,
      headers: { host: 'localhost' },
      socket: { remoteAddress: '127.0.0.1' },
    });
    server.emit('request', input, {
      writeHead(status, headers) {
        this.status = status;
        this.headers = headers;
      },
      end(body) {
        resolve({ status: this.status, headers: this.headers, body });
      },
    });
  });
}

test('company pages embed the latest report, select an annual comparison, and retain legacy report links', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'company-report-page-'));
  const path = join(directory, 'analysis.sqlite');
  const store = openAnalysisStore(path);
  const db = new DatabaseSync(path);
  try {
    store.catalog.saveSearch({
      market: 'US',
      companies: [{
        name: 'Apple Inc.',
        ticker: 'AAPL',
        cik,
        filings: ['2024', '2025', '2026'].map((year) => filing(year)),
      }],
    });
    const id = companyId('US', cik);
    const company = store.catalog.company(id);
    const primary = company.filings.find((item) => item.report_date === '2026-09-30');
    const prior = company.filings.find((item) => item.report_date === '2025-09-30');
    assert.deepEqual(store.catalog.defaultReportSelection(id), {
      primaryId: primary.id,
      priorId: prior.id,
      additionalIds: [],
    });
    const sparse = store.catalog.saveSearch({
      market: 'US',
      companies: [{
        name: 'Sparse Filings Inc.',
        ticker: 'SPRS',
        cik: '0000000321',
        filings: [
          { ...filing('2024', '0000000321', '10-Q'), reportDate: '2024-06-30', filingDate: '2024-08-01' },
          { ...filing('2025', '0000000321', '10-Q'), reportDate: '2025-06-30', filingDate: '2025-08-01' },
          { ...filing('2025', '0000000321', '10-K', '000002'), reportDate: '2025-12-31', filingDate: '2026-03-01' },
        ],
      }],
    });
    const sparseId = companyId('US', '0000000321'),
      sparseAnnual = sparse.companies[0].filings[2].filingId;
    assert.deepEqual(store.catalog.defaultReportSelection(sparseId), {
      primaryId: sparseAnnual,
      priorId: '',
      additionalIds: [],
    });
    const german = store.catalog.saveSearch({
      market: 'DE',
      filings: ['2024', '2025'].map((year) => ({
        company: 'Beispiel GmbH',
        information: `Jahresabschluss zum 31.12.${year}`,
        title: 'Jahresabschluss',
        date: `${Number(year) + 1}-05-01`,
        url: `https://www.unternehmensregister.de/de/publication?payload=${year}`,
      })),
    });
    const germanId = german.filings[0].companyId;
    assert.deepEqual(
      store.catalog.defaultReportSelection(germanId),
      {
        primaryId: german.filings.find((item) => item.information.includes('2025')).filingId,
        priorId: german.filings.find((item) => item.information.includes('2024')).filingId,
        additionalIds: [],
      },
    );
    const report = store.catalog.enqueueReport({
      companyId: id,
      primaryId: primary.id,
      priorId: prior.id,
    });
    const sourceText = '<p>Revenue increased.</p>',
      sourceHash = createHash('sha256').update(sourceText).digest('hex');
    const repeatedFinding = { title: { en: 'Identical issue' } };
    const evidenceFinding = {
      title: { en: 'Revenue basis' },
      explanation: { en: 'The basis is explained in the filing.' },
      evidence: [{ filingId: primary.id, anchor: 's1', quote: 'Revenue increased.' }],
    };
    db.prepare('UPDATE report_runs SET status=?,stage=?,payload=?,created_at=? WHERE id=?').run(
      'partial',
      'finished',
      JSON.stringify({
        filings: [
          { id: primary.id, formType: '10-K', title: primary.title, period: primary.report_date, status: 'retrieved', source: { language: 'en', sha256: sourceHash } },
          { id: prior.id, formType: '10-K', title: prior.title, period: prior.report_date, role: 'prior', status: 'retrieved' },
        ],
        summary: [{ text: { en: 'Revenue increased.', de: 'Der Umsatz stieg.' }, evidence: [] }],
        changes: [],
        findings: [repeatedFinding, repeatedFinding, evidenceFinding],
        risks: [],
        coverage: { reviewed: 2, total: 2, rejected: 0, complete: false },
        score: 100,
        scoreGate: 'preliminary',
      }),
      '2026-12-01T00:00:00Z',
      report.id,
    );
    const pending = store.catalog.enqueueReport({ companyId: id, primaryId: primary.id });
    mkdirSync(join(directory, 'library'));
    writeFileSync(join(directory, 'library', `${primary.id}.source`), sourceText);
    const anchorsPath = join(directory, 'library', `${primary.id}.anchors.json`);
    writeFileSync(anchorsPath, JSON.stringify([{ id: 's1', text: 'Revenue increased.' }]));
    db.prepare('INSERT INTO library_documents VALUES(?,?,?,?,?,?,?)').run(
      primary.id, 'html', '', '', JSON.stringify({ sha256: sourceHash, language: 'en' }), 25, '2026-12-01',
    );
    const other = store.catalog.saveSearch({
      market: 'US',
      companies: [{ name: 'Other Inc.', ticker: 'OTHER', cik: '0000000001', filings: [filing('2026', '0000000001')] }],
    });
    const otherReport = store.catalog.enqueueReport({
      companyId: other.companies[0].companyId,
      primaryId: other.companies[0].filings[0].filingId,
    });
    const server = createServer({
      tls: {},
      allowedHosts: new Set(['localhost']),
      rateLimit: 100,
      html: readFileSync(require.resolve('../public/index.html'), 'utf8'),
      analysisStore: store,
      analysisDataDir: directory,
    });

    const emptyReport = await request(server, `/companies/${sparseId}?lang=en`);
    assert.match(emptyReport.body, /No saved report yet/);
    const emptyReportDe = await request(server, `/companies/${sparseId}?lang=de`);
    assert.match(emptyReportDe.body, /Noch kein gespeicherter Bericht/);
    const page = await request(server, `/companies/${id}`);
    assert.equal(page.status, 200);
    assert.match(page.body, /Revenue increased\./);
    assert.match(page.body, /Primary filing/);
    assert.match(page.body, /Prior filing/);
    assert.match(page.body, new RegExp(`<option value="${primary.id}"[^>]* selected>`));
    assert.match(page.body, new RegExp(`<option value="${prior.id}"[^>]* selected>`));
    assert.match(page.body, /Saved reports|Gespeicherte Berichte/);
    assert.match(page.body, /class="report-setup"/);
    assert.match(page.body, /Filing report/);
    assert.doesNotMatch(page.body, /Company report<\/h1>/);
    const pendingPage = await request(server, `/companies/${id}?report=${pending.id}`);
    assert.doesNotMatch(pendingPage.body, /Revenue basis/);
    assert.match(pendingPage.body, /Bias score unavailable for this report/);

    const sourceLink = /<article id="finding-1">.*?href="([^"]+)"/s.exec(page.body)[1].replaceAll('&amp;', '&');
    assert.equal(new URL(sourceLink, 'https://localhost').searchParams.get('sourceHash'), sourceHash);
    const viewer = await request(server, sourceLink);
    assert.equal(viewer.status, 200);
    assert.match(viewer.body, new RegExp(`report=${report.id}&amp;lang=en#finding-1`));
    assert.ok(viewer.body.includes(`"evidenceKey":"${new URL(sourceLink, 'https://localhost').searchParams.get('evidence')}"`));
    writeFileSync(anchorsPath, '[]');
    assert.equal((await request(server, sourceLink)).status, 410);
    writeFileSync(join(directory, 'library', `${primary.id}.source`), '<p>Changed source.</p>');
    assert.equal((await request(server, sourceLink)).status, 410);
    writeFileSync(join(directory, 'library', `${primary.id}.source`), sourceText);
    assert.equal((await request(server, `/documents/${primary.id}/source?report=${report.id}&sourceHash=${sourceHash}`)).status, 200);

    const selected = await request(server, `/companies/${id}?report=${report.id}&lang=de`);
    assert.equal(selected.status, 200);
    assert.match(selected.body, /Der Umsatz stieg\./);
    assert.match(selected.body, /Hauptdokument/);
    assert.match(selected.body, /Vergleichsdokument/);

    const oldLink = await request(server, `/reports/${report.id}?lang=de`);
    assert.equal(oldLink.status, 302);
    assert.equal(oldLink.headers.location, `/companies/${id}?report=${report.id}&lang=de`);

    const foreignReport = await request(server, `/companies/${id}?report=${otherReport.id}`);
    assert.equal(foreignReport.status, 404);
  } finally {
    db.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
