'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server');
const { normalizeFilings, openAnalysisStore } = require('../src/analysis-store');

const sec = { market: 'US', cik: '0000320193', accession: '0000320193-26-000001', url: 'https://www.sec.gov/Archives/edgar/data/320193/000032019326000001/aapl-20260926.htm', title: 'Example 10-K', formType: '10-K' };
const german = { market: 'DE', url: 'https://www.unternehmensregister.de/de/publication/example', title: 'Example Jahresabschluss', formType: '' };

function apiRequest(server, { method, url, body, headers = {} }) {
  return new Promise((resolve) => {
    const request = new EventEmitter();
    Object.assign(request, { method, url, headers: { host: 'localhost', ...headers }, socket: { remoteAddress: '127.0.0.1' } });
    server.emit('request', request, { writeHead(status, responseHeaders) { this.status = status; this.headers = responseHeaders; }, end(value) { this.body = value; resolve(this); } });
    if (body !== undefined) {
      request.emit('data', Buffer.from(body));
      request.emit('end');
    }
  });
}

function createTestServer(analysisStore) {
  return createServer({ tls: {}, allowedHosts: new Set(['localhost']), rateLimit: 10,
    html: readFileSync(require.resolve('../public/index.html'), 'utf8'), analysisStore, analysisDataDir: '/missing-analysis-data' });
}

test('validates source references and rejects arbitrary fetch destinations', () => {
  assert.equal(normalizeFilings([sec, german]).length, 2);
  for (const item of [
    { ...sec, url: 'https://attacker.example/Archives/edgar/data/320193/000032019326000001/a.htm' },
    { ...sec, url: 'https://www.sec.gov/Archives/edgar/data/320193/000032019326000001/../secret' },
    { ...german, url: 'https://www.unternehmensregister.de/de/search?redirect=https://attacker.example/' },
    { ...german, url: 'http://www.unternehmensregister.de/de/publication/example' }
  ]) assert.throws(() => normalizeFilings([item]));
});

test('legacy sentiment GET routes remain read-only and serve saved results', async () => {
  const directory = mkdtempSync(join(__dirname, '.analysis-api-test-'));
  const dataDirectory = join(directory, 'data');
  mkdirSync(dataDirectory);
  const store = openAnalysisStore(join(dataDirectory, 'analysis.sqlite'));
  const db = new DatabaseSync(join(dataDirectory, 'analysis.sqlite'));
  const server = createServer({ tls: {}, allowedHosts: new Set(['localhost']), rateLimit: 10,
    html: readFileSync(require.resolve('../public/index.html'), 'utf8'), analysisStore: store, analysisDataDir: dataDirectory });
  try {
    const jobs = [
      { id: '00000000-0000-4000-8000-000000000001', filing: sec },
      { id: '00000000-0000-4000-8000-000000000002', filing: german },
    ];
    const insert = db.prepare(`INSERT INTO analysis_jobs
      (id,source_key,market,filing_url,title,status,created_at,updated_at)
      VALUES(?,?,?,?,?,'queued',?,?)`);
    for (const { id, filing } of jobs)
      insert.run(id, `legacy:${id}`, filing.market, filing.url, filing.title, '2026-01-01', '2026-01-01');
    const batch = await apiRequest(server, { method: 'GET', url: `/api/analysis-jobs?ids=${jobs.map(job => job.id).join(',')}` });
    assert.equal(batch.status, 200);
    assert.equal(JSON.parse(batch.body).jobs.length, 2);
    const one = await apiRequest(server, { method: 'GET', url: `/api/analysis-jobs/${jobs[0].id}` });
    assert.equal(one.status, 200);
    assert.equal(JSON.parse(one.body).job.id, jobs[0].id);
    assert.equal(JSON.parse(one.body).result, null);
    const resultDirectory = join(dataDirectory, 'documents');
    mkdirSync(resultDirectory);
    writeFileSync(join(resultDirectory, `${jobs[0].id}.result.json`), JSON.stringify({ passages: [{ original: '<script>source</script>', sentiment: { label: 'neutral' } }] }));
    db.prepare("UPDATE analysis_jobs SET status='complete' WHERE id=?").run(jobs[0].id);
    const final = await apiRequest(server, { method: 'GET', url: `/api/analysis-jobs/${jobs[0].id}` });
    assert.equal(final.status, 200);
    assert.equal(JSON.parse(final.body).result.passages[0].sentiment.label, 'neutral');
    const page = await apiRequest(server, { method: 'GET', url: `/analysis/${jobs[0].id}?lang=de` });
    assert.equal(page.status, 200);
    assert.match(page.body, /Textstimmung/);
    assert.match(page.body, /<a class="skip" href="#main">Zum Inhalt<\/a>/);
    assert.match(page.body, /<main id="main" tabindex="-1">/);
    assert.match(page.body, /Help &amp; Documentation/);
    assert.match(page.body, /&lt;script&gt;source&lt;\/script&gt;/);
    assert.match(page.body, /Neutral/);
    const pendingPage = await apiRequest(server, { method: 'GET', url: `/analysis/${jobs[1].id}` });
    assert.match(pendingPage.body, /Queued/);
    const crossOrigin = await apiRequest(server, { method: 'POST', url: '/api/analysis-jobs', body: JSON.stringify({ filings: [sec] }),
      headers: { 'content-type': 'application/json', origin: 'https://attacker.example' } });
    assert.equal(crossOrigin.status, 410);
  } finally { db.close(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('rejects malformed, oversized, and missing job requests', async () => {
  const store = openAnalysisStore(':memory:');
  const server = createTestServer(store);
  try {
    const invalid = await apiRequest(server, { method: 'POST', url: '/api/analysis-jobs', body: JSON.stringify({ filings: [{ ...sec, url: 'https://example.com/' }] }), headers: { 'content-type': 'application/json' } });
    assert.equal(invalid.status, 410);
    const oversized = await apiRequest(server, { method: 'POST', url: '/api/analysis-jobs', headers: { 'content-type': 'application/json', 'content-length': '20000' } });
    assert.equal(oversized.status, 410);
    const missing = await apiRequest(server, { method: 'GET', url: '/api/analysis-jobs/00000000-0000-4000-8000-000000000000' });
    assert.equal(missing.status, 404);
  } finally { store.close(); }
});

test('standalone sentiment POST routes are retired while legacy GET remains available', async () => {
  const store = openAnalysisStore(':memory:');
  const server = createTestServer(store);
  try {
    assert.equal(store.enqueue, undefined);
    const create = await apiRequest(server, { method: 'POST', url: '/api/analysis-jobs', body: JSON.stringify({ filings: [german] }),
      headers: { 'content-type': 'application/json', 'content-length': '20' } });
    assert.equal(create.status, 410);
    assert.match(create.body, /Start a report from a company page/);
    const upload = await apiRequest(server, { method: 'POST', url: '/api/analysis-jobs/00000000-0000-4000-8000-000000000001/upload?filename=report.txt&language=en',
      headers: { 'content-length': '10', 'content-type': 'text/plain' } });
    assert.equal(upload.status, 410);
    assert.match(upload.body, /Start a report from a company page/);
  } finally { store.close(); }
});
