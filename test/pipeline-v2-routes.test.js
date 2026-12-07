'use strict';

const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');
const { createServer } = require('../src/server');
const { MAX_STORAGE, openAnalysisStore } = require('../src/analysis-store');
const { companyId } = require('../src/company-store');

const now = '2026-12-01T00:00:00.000Z';
const germanResults = {
  market: 'DE',
  filings: [
    { company: 'Beispiel GmbH', information: 'Jahresabschluss zum 31.12.2025', title: 'Jahresabschluss', date: '2026-05-01', url: 'https://www.unternehmensregister.de/de/publication/example-2025' },
    { company: 'Beispiel GmbH', information: 'Jahresabschluss zum 31.12.2024', title: 'Jahresabschluss', date: '2025-05-01', url: 'https://www.unternehmensregister.de/de/publication/example-2024' },
  ],
};

function serverRequest(server, method, url, body, headers = {}) {
  const chunks = body === undefined
    ? []
    : Array.isArray(body)
      ? body.map((chunk) => Buffer.from(chunk))
      : [Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))];
  const input = Readable.from(chunks);
  const inputHeaders = { host: 'localhost', origin: 'https://localhost', ...headers };
  if (body !== undefined && !inputHeaders['content-length'] && !inputHeaders['transfer-encoding']) {
    inputHeaders['content-length'] = String(chunks.reduce((n, chunk) => n + chunk.length, 0));
  }
  Object.assign(input, { method, url, headers: inputHeaders, socket: { remoteAddress: '127.0.0.1' } });
  return new Promise((resolve) => {
    server.emit('request', input, {
      writeHead(status, responseHeaders) { this.status = status; this.headers = responseHeaders; },
      end(responseBody) { resolve({ status: this.status, headers: this.headers, body: responseBody }); },
    });
  });
}

function setup(directory) {
  const path = join(directory, 'analysis.sqlite');
  const store = openAnalysisStore(path);
  const db = new DatabaseSync(path);
  const result = store.catalog.saveSearch(germanResults);
  const filings = result.filings.map((item) => store.catalog.filing(item.filingId));
  return { path, store, db, company: result.filings[0].companyId, filings };
}

function failedRun(store, db, company, filing, { stage = 'retrieving', reasonCode = 'source_unavailable', ids = [filing.id] } = {}) {
  const run = store.catalog.enqueueReport({ companyId: company, primaryId: filing.id, additionalIds: ids.slice(1) });
  db.prepare('UPDATE report_runs SET status=?,stage=?,payload=? WHERE id=?').run(
    'unavailable',
    'finished',
    JSON.stringify({
      preprocessing: {
        status: 'unavailable',
        diagnostic: { stage, filingId: filing.id, reasonCode, message: 'Source unavailable.' },
      },
      filings: ids.map((id) => ({ id, market: 'DE', status: 'unavailable', error: 'Source unavailable.' })),
    }),
    run.id,
  );
  return run;
}

function uploadUrl(runId, filingId, filename = 'statement.txt', language = 'en') {
  const query = new URLSearchParams({ filingId, filename, language });
  return `/api/report-runs/${runId}/upload?${query}`;
}

function reportBody(company, filing, failed, uploadId) {
  return { companyId: company, primaryId: filing.id, priorId: '', additionalIds: [], failedRunId: failed.id, uploadIds: { [filing.id]: uploadId } };
}

test('one-time v1 migration supersedes pending work, preserves completed data, and survives repeated initialization', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pipeline-v2-migration-'));
  const path = join(directory, 'analysis.sqlite');
  const db = new DatabaseSync(path);
  const company = companyId('US', '0000000001'), filing = 'a'.repeat(64);
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const jobs = [randomUUID(), randomUUID(), randomUUID()];
  try {
    db.exec(readFileSync(require.resolve('../src/analysis-schema.sql'), 'utf8'));
    db.exec('PRAGMA user_version=1');
    db.prepare('INSERT INTO companies(id,market,identity,name) VALUES(?,?,?,?)').run(company, 'US', '0000000001', 'Example Inc.');
    db.prepare('INSERT INTO company_filings(id,company_id,source_key,market,url,title) VALUES(?,?,?,?,?,?)')
      .run(filing, company, 'US:0000000001:000001', 'US', 'https://www.sec.gov/example', 'Example 10-K');
    const insertReport = db.prepare(`INSERT INTO report_runs(id,company_id,primary_id,filing_ids,status,stage,created_at,payload,artifact_bytes)
      VALUES(?,?,?,?,?,?,?,?,?)`);
    insertReport.run(ids[0], company, filing, JSON.stringify([filing]), 'queued', 'queued', now, null, 11);
    insertReport.run(ids[1], company, filing, JSON.stringify([filing]), 'running', 'reviewing', now, null, 12);
    insertReport.run(ids[2], company, filing, JSON.stringify([filing]), 'complete', 'finished', now, '{"score":77}', 13);
    const insertJob = db.prepare(`INSERT INTO analysis_jobs(id,source_key,market,filing_url,title,status,artifact_bytes,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?)`);
    insertJob.run(jobs[0], 'old:queued', 'US', 'https://www.sec.gov/1', 'Queued', 'queued', 21, now, now);
    insertJob.run(jobs[1], 'old:running', 'US', 'https://www.sec.gov/2', 'Running', 'fetching', 22, now, now);
    insertJob.run(jobs[2], 'old:complete', 'US', 'https://www.sec.gov/3', 'Complete', 'complete', 23, now, now);
    db.prepare('INSERT INTO analysis_uploads VALUES(?,?,?,?,?)').run(jobs[2], 'original.pdf', 'application/pdf', 'en', 'b'.repeat(64));
    db.prepare('INSERT INTO library_documents VALUES(?,?,?,?,?,?,?)').run(filing, 'html', 'original.source', 'original.anchors', '{}', 25, now);
    db.prepare('INSERT INTO company_assessments VALUES(?,?,?)').run(company, '{"legacy":true}', now);
    db.close();

    let store = openAnalysisStore(path);
    let check = new DatabaseSync(path);
    assert.equal(check.prepare('PRAGMA user_version').get().user_version, 2);
    assert.deepEqual(check.prepare('SELECT status,stage,payload,artifact_bytes FROM report_runs WHERE id IN (?,?) ORDER BY id').all(ids[0], ids[1]).map((row) => [row.status, row.stage, row.payload, row.artifact_bytes]).sort(), [
      ['unavailable', 'superseded', null, 0], ['unavailable', 'superseded', null, 0],
    ]);
    assert.equal(check.prepare('SELECT status,payload,artifact_bytes,pipeline_version,upload_ids FROM report_runs WHERE id=?').get(ids[2]).payload, '{"score":77}');
    assert.deepEqual(check.prepare('SELECT status,artifact_bytes,completed_at FROM analysis_jobs WHERE id IN (?,?) ORDER BY id').all(jobs[0], jobs[1]).map((row) => [row.status, row.artifact_bytes, Boolean(row.completed_at)]).sort(), [
      ['unavailable', 21, true], ['unavailable', 22, true],
    ]);
    assert.equal(check.prepare('SELECT status FROM analysis_jobs WHERE id=?').get(jobs[2]).status, 'complete');
    assert.equal(check.prepare('SELECT COUNT(*) AS n FROM analysis_uploads WHERE job_id=?').get(jobs[2]).n, 1);
    assert.equal(check.prepare('SELECT COUNT(*) AS n FROM library_documents WHERE filing_id=?').get(filing).n, 1);
    assert.equal(check.prepare('SELECT COUNT(*) AS n FROM company_assessments').get().n, 0);
    assert.equal(store.catalog.company(company).reports.length, 0);
    assert.equal(store.catalog.company(company).assessment, null);
    assert.equal(store.catalog.report(ids[2]).payload, null);
    const legacyColumns = check.prepare('SELECT pipeline_version,upload_ids FROM report_runs WHERE id=?').get(ids[2]);
    assert.equal(legacyColumns.pipeline_version, 1);
    assert.equal(legacyColumns.upload_ids, '{}');
    const server = createServer({
      tls: {}, allowedHosts: new Set(['localhost']), rateLimit: 100,
      html: readFileSync(require.resolve('../public/index.html'), 'utf8'), analysisStore: store, analysisDataDir: directory,
    });
    const oldReport = await serverRequest(server, 'GET', `/api/report-runs/${ids[2]}`);
    assert.equal(oldReport.status, 200);
    assert.equal(JSON.parse(oldReport.body).payload, null);
    assert.doesNotMatch(oldReport.body, /"score":77/);
    check.close();

    const current = store.catalog.enqueueReport({ companyId: company, primaryId: filing });
    const newJob = randomUUID();
    check = new DatabaseSync(path);
    check.prepare("UPDATE report_runs SET status='complete',payload='{}' WHERE id=?").run(current.id);
    check.prepare('INSERT INTO company_assessments VALUES(?,?,?)').run(company, '{"current":true}', now);
    check.prepare(`INSERT INTO analysis_jobs(id,source_key,market,filing_url,title,status,created_at,updated_at)
      VALUES(?,?,?,?,'New queued job','queued',?,?)`).run(newJob, 'post-v2:queued', 'US', 'https://www.sec.gov/new', now, now);
    check.close();
    store.close();

    store = openAnalysisStore(path);
    check = new DatabaseSync(path);
    assert.equal(check.prepare('PRAGMA user_version').get().user_version, 2);
    assert.equal(check.prepare('SELECT status FROM analysis_jobs WHERE id=?').get(newJob).status, 'queued');
    assert.equal(check.prepare('SELECT COUNT(*) AS n FROM company_assessments').get().n, 1);
    assert.equal(store.catalog.company(company).assessment.payload, '{"current":true}');
    assert.equal(store.catalog.company(company).reportTotal, 1);
    check.close();
    store.close();
  } finally {
    try { db.close(); } catch {}
    rmSync(directory, { recursive: true, force: true });
  }
});

test('upload is staged without sentiment enqueue, hash-bound, and atomically claimed by one explicit report', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'report-upload-route-'));
  const { path, store, db, company, filings } = setup(directory);
  const filing = filings[0], failed = failedRun(store, db, company, filing);
  const server = createServer({
    tls: {}, allowedHosts: new Set(['localhost']), rateLimit: 100,
    html: readFileSync(require.resolve('../public/index.html'), 'utf8'), analysisStore: store, analysisDataDir: directory,
  });
  const bytes = Buffer.from('financial statement and source bytes');
  try {
    const staged = await serverRequest(server, 'POST', uploadUrl(failed.id, filing.id), [bytes.subarray(0, 9), bytes.subarray(9)], {
      'content-type': 'application/octet-stream',
    });
    assert.equal(staged.status, 201);
    const { uploadId } = JSON.parse(staged.body);
    assert.deepEqual(Object.keys(JSON.parse(staged.body)), ['uploadId']);
    const row = db.prepare('SELECT * FROM report_uploads WHERE id=?').get(uploadId);
    assert.equal(row.failed_run_id, failed.id);
    assert.equal(row.filing_id, filing.id);
    assert.equal(row.run_id, null);
    assert.equal(row.size, bytes.length);
    assert.equal(row.sha256, createHash('sha256').update(bytes).digest('hex'));
    assert.equal(readFileSync(join(directory, 'uploads', `${uploadId}.upload`)).toString(), bytes.toString());
    assert.equal(store.storageBytes(), bytes.length);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM analysis_jobs').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM report_runs').get().n, 1);

    const uploadPath = join(directory, 'uploads', `${uploadId}.upload`);
    assert.equal((await serverRequest(server, 'POST', '/api/report-runs', reportBody(company, filing, { id: randomUUID() }, uploadId), {
      'content-type': 'application/json',
    })).status, 409);
    writeFileSync(uploadPath, Buffer.from('tampered bytes with changed content'));
    const body = reportBody(company, filing, failed, uploadId);
    assert.equal((await serverRequest(server, 'POST', '/api/report-runs', body, { 'content-type': 'application/json' })).status, 409);
    assert.equal(db.prepare('SELECT run_id FROM report_uploads WHERE id=?').get(uploadId).run_id, null);
    writeFileSync(uploadPath, bytes);

    const requests = await Promise.all([
      serverRequest(server, 'POST', '/api/report-runs', body, { 'content-type': 'application/json' }),
      serverRequest(server, 'POST', '/api/report-runs', body, { 'content-type': 'application/json' }),
    ]);
    assert.deepEqual(requests.map((response) => response.status).sort(), [202, 409], JSON.stringify(requests));
    const created = requests.find((response) => response.status === 202);
    const runId = JSON.parse(created.body).id;
    const report = db.prepare('SELECT pipeline_version,upload_ids,status FROM report_runs WHERE id=?').get(runId);
    assert.equal(report.pipeline_version, 2);
    assert.deepEqual(JSON.parse(report.upload_ids), { [filing.id]: uploadId });
    assert.equal(report.status, 'queued');
    assert.equal(db.prepare('SELECT run_id FROM report_uploads WHERE id=?').get(uploadId).run_id, runId);
    assert.equal(existsSync(uploadPath), true);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM report_runs').get().n, 2);
    assert.equal(requests.filter((response) => response.status === 409).length, 1);

    const repeated = db.prepare('SELECT status FROM analysis_jobs WHERE id=?').get(uploadId);
    assert.equal(repeated, undefined);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM analysis_jobs').get().n, 0);
    assert.equal(store.catalog.company(company).reportTotal, 2);
  } finally {
    db.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('upload ownership, source stage, cached originals, and German/demo checks are enforced', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'report-upload-ownership-'));
  const { store, db, company, filings } = setup(directory);
  const [primary, other] = filings;
  const failed = failedRun(store, db, company, primary);
  const translationFailure = failedRun(store, db, company, primary, { stage: 'translating', reasonCode: 'translation_failed' });
  const server = createServer({
    tls: {}, allowedHosts: new Set(['localhost']), rateLimit: 100,
    html: readFileSync(require.resolve('../public/index.html'), 'utf8'), analysisStore: store, analysisDataDir: directory,
  });
  try {
    assert.equal((await serverRequest(server, 'POST', uploadUrl(failed.id, other.id), Buffer.from('text'), { 'content-type': 'text/plain' })).status, 409);
    assert.equal((await serverRequest(server, 'POST', uploadUrl(translationFailure.id, primary.id), Buffer.from('text'), { 'content-type': 'text/plain' })).status, 409);
    assert.equal((await serverRequest(server, 'POST', uploadUrl(failed.id, primary.id), Buffer.from('text'), {
      'content-type': 'text/plain', origin: 'https://attacker.example',
    })).status, 403);
    assert.equal((await serverRequest(server, 'POST', uploadUrl(failed.id, primary.id, 'bad.exe'), Buffer.from('text'), {
      'content-type': 'text/plain',
    })).status, 400);
    assert.equal((await serverRequest(server, 'POST', uploadUrl(failed.id, primary.id, 'statement.txt', 'fr'), Buffer.from('text'), {
      'content-type': 'text/plain',
    })).status, 400);
    assert.equal((await serverRequest(server, 'POST', uploadUrl(failed.id, primary.id, 'statement.pdf'), Buffer.from('not a PDF'), {
      'content-type': 'application/pdf',
    })).status, 400);
    assert.equal((await serverRequest(server, 'POST', uploadUrl(failed.id, primary.id), Buffer.from('short'), {
      'content-type': 'text/plain', 'content-length': '12',
    })).status, 400);
    assert.equal((await serverRequest(server, 'POST', uploadUrl(failed.id, primary.id), undefined, {
      'content-type': 'text/plain', 'content-length': String(26 * 1024 * 1024),
    })).status, 413);
    assert.equal((await serverRequest(server, 'POST', uploadUrl(failed.id, primary.id), Buffer.from('text'), {
      'content-type': 'text/plain', 'transfer-encoding': 'chunked',
    })).status, 413);

    db.prepare('INSERT INTO library_documents VALUES(?,?,?,?,?,?,?)').run(primary.id, 'html', 'cached.source', 'cached.anchors', '{}', 20, now);
    assert.doesNotThrow(() => store.catalog.assertReportUploadAllowed(failed.id, primary.id));
    const stagedCachedSource = await serverRequest(server, 'POST', uploadUrl(failed.id, primary.id), Buffer.from('replacement source'), {
      'content-type': 'text/plain',
    });
    assert.equal(stagedCachedSource.status, 201);

    const usCompany = companyId('US', '0000000321');
    store.catalog.saveSearch({
      market: 'US',
      companies: [{ name: 'Other Inc.', cik: '0000000321', filings: [{
        form: '10-K', accession: '0000000321-26-000001',
        url: 'https://www.sec.gov/Archives/edgar/data/321/000000032126000001/report.htm',
        filingDate: '2026-11-01', reportDate: '2026-09-30', description: 'Annual report',
      }] }],
    });
    const usFiling = store.catalog.company(usCompany).filings[0];
    const usRun = store.catalog.enqueueReport({ companyId: usCompany, primaryId: usFiling.id });
    db.prepare("UPDATE report_runs SET status='unavailable',stage='finished',payload=? WHERE id=?")
      .run(JSON.stringify({ filings: [{ id: usFiling.id, market: 'US', status: 'unavailable' }] }), usRun.id);
    db.prepare('UPDATE report_runs SET payload=? WHERE id=?').run(JSON.stringify({
      preprocessing: { status: 'unavailable', diagnostic: { stage: 'retrieving', filingId: usFiling.id, reasonCode: 'source_unavailable' } },
    }), usRun.id);
    assert.throws(() => store.catalog.assertReportUploadAllowed(usRun.id, usFiling.id), /Upload requires/);

    const demoId = 'c'.repeat(64);
    db.prepare('INSERT INTO company_filings(id,company_id,source_key,market,url,title) VALUES(?,?,?,?,?,?)')
      .run(demoId, company, 'DE:local-fictional:example', 'DE', 'https://www.unternehmensregister.de/de/publication/demo', 'Demo filing');
    const demoRun = randomUUID();
    db.prepare(`INSERT INTO report_runs(id,company_id,primary_id,filing_ids,status,stage,created_at,payload,pipeline_version)
      VALUES(?,?,?,?,?,?,?,?,2)`).run(demoRun, company, demoId, JSON.stringify([demoId]), 'unavailable', 'finished', now,
      JSON.stringify({ filings: [{ id: demoId, market: 'DE', status: 'unavailable' }] }));
    assert.throws(() => store.catalog.assertReportUploadAllowed(demoRun, demoId), /Upload requires/);
  } finally {
    db.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('upload quota and cleanup count staged bytes without deleting queued or running inputs', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'report-upload-cleanup-'));
  const { store, db, company, filings } = setup(directory);
  const filing = filings[0], failed = failedRun(store, db, company, filing);
  const server = createServer({
    tls: {}, allowedHosts: new Set(['localhost']), rateLimit: 100,
    html: readFileSync(require.resolve('../public/index.html'), 'utf8'), analysisStore: store, analysisDataDir: directory,
  });
  const bytes = Buffer.from('temporary source');
  try {
    const stagedResponse = await serverRequest(server, 'POST', uploadUrl(failed.id, filing.id), bytes, { 'content-type': 'text/plain' });
    const stagedId = JSON.parse(stagedResponse.body).uploadId;
    const stagedPath = join(directory, 'uploads', `${stagedId}.upload`);
    assert.equal(store.storageBytes(), bytes.length);
    db.prepare('UPDATE report_uploads SET created_at=? WHERE id=?').run('2000-01-01T00:00:00.000Z', stagedId);
    const expiredRetry = await serverRequest(server, 'POST', '/api/report-runs', reportBody(company, filing, failed, stagedId), { 'content-type': 'application/json' });
    assert.equal(expiredRetry.status, 409);
    const restarted = createServer({
      tls: {}, allowedHosts: new Set(['localhost']), rateLimit: 100,
      html: readFileSync(require.resolve('../public/index.html'), 'utf8'), analysisStore: store, analysisDataDir: directory,
    });
    assert.equal(db.prepare('SELECT 1 FROM report_uploads WHERE id=?').get(stagedId), undefined);
    assert.equal(existsSync(stagedPath), false);
    assert.equal(store.storageBytes(), 0);

    const active = await serverRequest(restarted, 'POST', uploadUrl(failed.id, filing.id), bytes, { 'content-type': 'text/plain' });
    const activeId = JSON.parse(active.body).uploadId;
    const activePath = join(directory, 'uploads', `${activeId}.upload`);
    const queued = await serverRequest(restarted, 'POST', '/api/report-runs', reportBody(company, filing, failed, activeId), { 'content-type': 'application/json' });
    const queuedId = JSON.parse(queued.body).id;
    const removeUpload = (id) => rmSync(join(directory, 'uploads', `${id}.upload`), { force: true });
    assert.equal(store.cleanupReportUploads(removeUpload).includes(activeId), false);
    assert.equal(existsSync(activePath), true);
    db.prepare("UPDATE report_runs SET status='running' WHERE id=?").run(queuedId);
    assert.equal(store.cleanupReportUploads(removeUpload).includes(activeId), false);
    db.prepare("UPDATE report_runs SET status='complete' WHERE id=?").run(queuedId);
    const removed = store.cleanupReportUploads(removeUpload);
    assert.ok(removed.includes(activeId));
    assert.deepEqual(store.cleanupReportUploads(removeUpload), []);
    assert.equal(db.prepare('SELECT 1 FROM report_uploads WHERE id=?').get(activeId), undefined);
    assert.deepEqual(JSON.parse(db.prepare('SELECT upload_ids FROM report_runs WHERE id=?').get(queuedId).upload_ids), { [filing.id]: activeId });
    assert.equal(store.storageBytes(), 0);

    db.prepare('UPDATE report_runs SET artifact_bytes=? WHERE id=?').run(MAX_STORAGE, failed.id);
    assert.equal((await serverRequest(restarted, 'POST', uploadUrl(failed.id, filing.id), bytes, { 'content-type': 'text/plain' })).status, 507);
  } finally {
    db.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
