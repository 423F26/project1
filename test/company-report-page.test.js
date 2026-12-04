'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server');
const { openAnalysisStore } = require('../src/analysis-store');
const { companyId } = require('../src/company-store');

const cik = '0000320193';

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
          { id: primary.id, formType: '10-K', title: primary.title, period: primary.report_date, status: 'retrieved' },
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
    writeFileSync(join(directory, 'library', `${primary.id}.source`), '<p>Revenue increased.</p>');
    db.prepare('INSERT INTO library_documents VALUES(?,?,?,?,?,?,?)').run(
      primary.id, 'html', '', '', '{}', 25, '2026-12-01',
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

    const page = await request(server, `/companies/${id}`);
    assert.equal(page.status, 200);
    assert.match(page.body, /Revenue increased\./);
    assert.match(page.body, /Primary filing/);
    assert.match(page.body, /Prior filing/);
    assert.match(page.body, new RegExp(`<option value="${primary.id}"[^>]* selected>`));
    assert.match(page.body, new RegExp(`<option value="${prior.id}"[^>]* selected>`));
    assert.match(page.body, /Saved reports|Gespeicherte Berichte/);
    assert.doesNotMatch(page.body, /Company report<\/h1>/);
    const pendingPage = await request(server, `/companies/${id}?report=${pending.id}`);
    assert.doesNotMatch(pendingPage.body, /Revenue basis/);

    const sourceLink = /<article id="finding-1">.*?href="([^"]+)"/s.exec(page.body)[1].replaceAll('&amp;', '&');
    const viewer = await request(server, sourceLink);
    assert.equal(viewer.status, 200);
    assert.match(viewer.body, new RegExp(`report=${report.id}&amp;lang=en#finding-1`));
    assert.ok(viewer.body.includes(`"evidenceKey":"${new URL(sourceLink, 'https://localhost').searchParams.get('evidence')}"`));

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
