'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  rmSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { EventEmitter } = require('node:events');
const { openAnalysisStore } = require('../src/analysis-store');
const { openStore, mountainDay } = require('../src/rss');
const { companyId } = require('../src/company-store');
const { createServer } = require('../src/server');
const { DatabaseSync } = require('node:sqlite');
const cik = '0000320193';
function fixture(year = '2026', n = '000001') {
  return {
    name: 'Apple Inc.',
    ticker: 'AAPL',
    cik,
    filings: [
      {
        form: '10-K',
        filingDate: year + '-10-30',
        reportDate: year + '-09-30',
        accession: `0000320193-${year.slice(2)}-${n}`,
        url: `https://www.sec.gov/Archives/edgar/data/320193/0000320193${year.slice(2)}${n}/report.htm`,
        description: 'Annual report',
      },
    ],
  };
}
function req(server, url, method = 'GET', body, headers = {}) {
  return new Promise((resolve) => {
    const r = new EventEmitter();
    Object.assign(r, {
      method,
      url,
      headers: { host: 'localhost', ...headers },
      socket: { remoteAddress: '127.0.0.1' },
    });
    server.emit('request', r, {
      writeHead(status, headers) {
        this.status = status;
        this.headers = headers;
      },
      end(body) {
        resolve({ ...this, body });
      },
    });
    if (body !== undefined) {
      r.emit('data', Buffer.from(JSON.stringify(body)));
      r.emit('end');
    }
  });
}
test('Mountain calendar handles midnight, daylight saving time and unknown dates', () => {
  assert.equal(mountainDay('2026-07-01T05:59:59Z'), '2026-06-30');
  assert.equal(mountainDay('2026-07-01T06:00:00Z'), '2026-07-01');
  assert.equal(mountainDay('2026-01-01T06:59:59Z'), '2025-12-31');
  assert.equal(mountainDay('2026-01-01T07:00:00Z'), '2026-01-01');
  assert.equal(mountainDay('2026-03-08T08:59:59Z'), '2026-03-08');
  assert.equal(mountainDay('2026-03-08T09:00:00Z'), '2026-03-08');
  assert.equal(mountainDay('2026-11-01T07:30:00Z'), '2026-11-01');
  assert.equal(mountainDay('2026-11-01T08:30:00Z'), '2026-11-01');
  assert.equal(mountainDay(null), '');
  assert.equal(mountainDay('invalid'), '');
});
test('rolling 24-hour first-discovered filter runs before grouping and pagination and preserves history', () => {
  const store = openStore(':memory:');
  try {
    const entries = [
      ['2026-07-01T06:00:00Z', 'today'],
      ['2026-07-01T05:59:59Z', 'old'],
      [null, 'unknown'],
    ].map(([date, key]) => ({
      sourceUrl: 'feed',
      publisher: 'SEC',
      itemId: key,
      title: 'Apple',
      companyName: 'Apple',
      link: 'https://www.sec.gov/' + key,
      publishedAt: date,
      excerpt: '',
      fetchedAt: key === 'old' ? '2026-07-01T09:59:59Z' : key === 'unknown' ? '2026-07-01T09:59:59Z' : '2026-07-01T10:00:00Z',
    }));
    store.save(entries);
    const p = store.page({ now: '2026-07-02T10:00:00Z' });
    assert.deepEqual(
      p.items.map((x) => x.link),
      ['https://www.sec.gov/today'],
    );
    assert.equal(p.totalCounts.sec, 1);
    assert.equal(store.page({ now: '2026-07-01T10:00:00Z' }).items.length, 3);
    assert.equal(store.page({ now: '2026-07-03T10:00:00Z' }).items.length, 0);
  } finally {
    store.close();
  }
});
test('filtering historical feed rows keeps timezone-formatting memory bounded', () => {
  const store = openStore(':memory:');
  try {
    store.save(Array.from({ length: 1500 }, (_, i) => ({
      sourceUrl: 'feed', publisher: 'ECB', itemId: String(i), title: 'Historical filing',
      link: 'https://example.org/' + i, publishedAt: '2025-01-01T12:00:00.000Z',
      excerpt: '', fetchedAt: '2025-01-01T12:00:00.000Z'
    })));
    const before = process.memoryUsage().rss;
    const page = store.page({ now: '2026-11-04T12:00:00Z' });
    const growth = process.memoryUsage().rss - before;
    assert.equal(page.items.length, 0);
    assert.ok(growth < 32 * 1024 ** 2, `Feed query allocated ${growth} bytes`);
  } finally {
    store.close();
  }
});
test('catalog deduplicates metadata, keeps identities separate, and only queues explicit same-company selections', () => {
  const s = openAnalysisStore(':memory:');
  try {
    const c = s.catalog;
    c.saveSearch({ market: 'US', companies: [fixture('2025'), fixture()] });
    c.saveSearch({ market: 'US', companies: [fixture()] });
    const id = companyId('US', cik),
      company = c.company(id);
    assert.equal(company.total, 2);
    assert.equal(company.reports.length, 0);
    const primary = company.filings[0],
      prior = company.filings[1];
    assert.equal(c.prior(primary.id).id, prior.id);
    assert.equal(
      c.enqueueReport({
        companyId: id,
        primaryId: primary.id,
        priorId: prior.id,
      }).status,
      'queued',
    );
    assert.throws(() =>
      c.enqueueReport({ companyId: 'other', primaryId: primary.id }),
    );
    assert.throws(() =>
      c.enqueueReport({
        companyId: id,
        primaryId: prior.id,
        priorId: primary.id,
      }),
    );
    c.saveSearch({
      market: 'DE',
      filings: [
        {
          company: 'Example GmbH',
          url: 'https://www.unternehmensregister.de/de/publication/a',
          title: 'Report',
          date: '2026-01-01',
        },
        {
          company: 'Example GmbH Berlin',
          url: 'https://www.unternehmensregister.de/de/publication/b',
          title: 'Report',
          date: '2026-01-01',
        },
      ],
    });
    assert.notEqual(
      companyId('DE', 'Example GmbH'),
      companyId('DE', 'Example GmbH Berlin'),
    );
  } finally {
    s.close();
  }
});
test('company history survives restarts without queuing analysis', () => {
  const dir = mkdtempSync(join(tmpdir(), 'company-'));
  try {
    let s = openAnalysisStore(join(dir, 'db'));
    s.catalog.saveSearch({ market: 'US', companies: [fixture()] });
    s.close();
    s = openAnalysisStore(join(dir, 'db'));
    assert.equal(s.catalog.company(companyId('US', cik)).total, 1);
    assert.equal(s.catalog.company(companyId('US', cik)).reports.length, 0);
    s.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('company/report APIs validate input, preserve manual execution and isolate source documents', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'company-http-')),
    s = openAnalysisStore(join(dir, 'analysis.sqlite'));
  try {
    s.catalog.saveSearch({ market: 'US', companies: [fixture()] });
    const id = companyId('US', cik),
      f = s.catalog.company(id).filings[0];
    const server = createServer({
      tls: {},
      allowedHosts: new Set(['localhost']),
      rateLimit: 100,
      html: readFileSync(require.resolve('../public/index.html'), 'utf8'),
      analysisStore: s,
      analysisDataDir: dir,
    });
    assert.equal((await req(server, '/companies/' + id)).status, 200);
    assert.equal(
      (await req(server, '/companies/' + id + '?lang=de')).status,
      200,
    );
    assert.equal(s.catalog.company(id).reports.length, 0);
    assert.equal(
      (await req(server, '/api/filings?from=2020-01-01')).status,
      400,
    );
    assert.equal(
      (
        await req(
          server,
          '/api/report-runs',
          'POST',
          { companyId: id, primaryId: f.id },
          {
            'content-type': 'application/json',
            origin: 'https://evil.example',
          },
        )
      ).status,
      403,
    );
    const r = await req(
      server,
      '/api/report-runs',
      'POST',
      { companyId: id, primaryId: f.id },
      { 'content-type': 'application/json' },
    );
    assert.equal(r.status, 202);
    const rid = JSON.parse(r.body).id;
    assert.equal((await req(server, '/reports/' + rid)).status, 302);
    assert.equal((await req(server, '/api/report-runs/' + rid)).status, 200);
    assert.equal((await req(server, '/documents/' + f.id)).status, 410);
    mkdirSync(join(dir, 'library'));
    writeFileSync(
      join(dir, 'library', f.id + '.source'),
      '<script>alert(1)</script><table><tr><td onclick="evil()" style="text-align:right;background:url(https://evil.example)">Revenue 123</td></tr></table><iframe src="https://evil.example"></iframe><img src="https://evil.example/pixel">',
    );
    writeFileSync(join(dir, 'library', f.id + '.anchors.json'), '[]');
    const db = new DatabaseSync(join(dir, 'analysis.sqlite'));
    db.prepare('INSERT INTO library_documents VALUES(?,?,?,?,?,?,?)').run(
      f.id,
      'html',
      f.id + '.source',
      f.id + '.anchors.json',
      '{}',
      100,
      new Date().toISOString(),
    );
    const reportPayload = {
      coverage: { reviewed: 2, total: 3, rejected: 1, complete: false },
      scoreGate: 'approved',
      score: 70,
      risks: [{
        category: 'liquidity',
        text: { en: 'Reported cash.', de: 'Ausgewiesene Zahlungsmittel.' },
        value: 12,
        unit: 'USD',
      }],
      filings: [{
        id: f.id,
        title: 'Example',
        formType: '10-K',
        period: '2026',
        role: 'primary',
        status: 'retrieved',
        coverage: { extractionGaps: true },
      }],
    };
    const saveReport = db.prepare('UPDATE report_runs SET status=?,payload=? WHERE id=?');
    saveReport.run('partial', JSON.stringify(reportPayload), rid);
    const selected = `/companies/${id}?report=${rid}`;
    const legacy = await req(server, selected);
    assert.match(legacy.body, /Bias score unavailable/);
    assert.doesNotMatch(legacy.body, /70\/100/);
    assert.equal(JSON.parse((await req(server, `/api/report-runs/${rid}`)).body).payload.score, null);
    assert.equal((await req(server, `/api/reports/${rid}/review`, 'POST', {})).status, 405);

    reportPayload.scoreGate = 'preliminary';
    reportPayload.score = 0;
    saveReport.run('partial', JSON.stringify(reportPayload), rid);
    const partial = await req(server, selected);
    assert.match(partial.body, /2 of 3 passages reviewed/);
    assert.match(partial.body, /Preliminary bias score for covered material: 0\/100/);
    assert.match(partial.body, /class="report-value">12 <span>USD<\/span>/);
    assert.match(partial.body, /may miss bias or misinterpret disclosures/);
    const german = await req(server, selected + '&lang=de');
    assert.match(german.body, /2 von 3 Textabschnitten geprüft/);
    assert.match(german.body, /Vorläufiger Bias-Score für das erfasste Material: 0\/100/);
    db.close();
    const source = await req(server, '/documents/' + f.id + '/source');
    assert.equal(source.status, 200);
    assert.match(source.body, /<table>/);
    assert.doesNotMatch(source.body, /alert|onclick|evil\.example/);
    assert.match(
      source.headers['content-security-policy'],
      /script-src 'none'/,
    );
    const viewer = await req(server, '/documents/' + f.id);
    assert.equal(viewer.status, 200);
    assert.match(viewer.body, /class="document-layout document-only"/);
    assert.match(viewer.body, /aria-label="Document"/);
    assert.match(
      viewer.headers['content-security-policy'],
      /worker-src 'self'/,
    );
    assert.equal((await req(server, '/viewer-assets/pdf.mjs')).status, 200);
    assert.equal(
      (await req(server, '/viewer-assets/../../package.json')).status,
      404,
    );
  } finally {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('primary filing selection survives pagination and status polling stays bounded', async () => {
  const { JSDOM } = require('jsdom'),
    s = openAnalysisStore(':memory:');
  try {
    const company = {
      ...fixture(),
      filings: Array.from(
        { length: 21 },
        (_, i) => fixture('2026', String(i + 1).padStart(6, '0')).filings[0],
      ),
    };
    s.catalog.saveSearch({ market: 'US', companies: [company] });
    const id = companyId('US', cik),
      cachedFilings = s.catalog.company(id).filings,
      primaryId = cachedFilings[0].id,
      contextId = cachedFilings[1].id;
    const server = createServer({
      tls: {},
      allowedHosts: new Set(['localhost']),
      rateLimit: 100,
      html: readFileSync(require.resolve('../public/index.html'), 'utf8'),
      analysisStore: s,
      fetcher: async () => {
        throw Error('Publisher offline');
      },
    });
    const cached = JSON.parse(
      (await req(server, '/api/company-filings?market=US&company=AAPL')).body,
    );
    assert.equal(cached.cachedOnly, true);
    assert.equal(cached.companies[0].companyId, id);

    const state = encodeURIComponent(JSON.stringify({ primaryId, priorId: '', additionalIds: [contextId] }));
    const response = await req(server, `/companies/${id}?offset=20&state=${state}`);
    const dom = new JSDOM(response.body, {
      url: `https://localhost/companies/${id}?offset=20&state=${state}`,
      runScripts: 'outside-only',
    });
    try {
      let submitted;
      dom.window.fetch = async (_url, options) => {
        submitted = JSON.parse(options.body);
        return { ok: false, json: async () => ({ error: 'Fixture captured' }) };
      };
      dom.window.eval(dom.window.document.querySelector('script').textContent);
      const d = dom.window.document;
      assert.equal(d.querySelector('[name=additional]'), null);
      assert.equal(d.getElementById('primary').value, primaryId);
      assert.equal(d.querySelector(`[name="context"][value="${contextId}"]`).checked, true);
      assert.equal(d.getElementById('run').textContent, 'Run report');
      d.getElementById('run').click();
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(submitted, { companyId: id, primaryId, priorId: '', additionalIds: [contextId] });
      assert.equal(s.catalog.company(id).reports.length, 0);
    } finally {
      dom.window.close();
    }
    const f = s.catalog.company(id).filings[0];
    const run = s.catalog.enqueueReport({ companyId: id, primaryId: f.id });
    const status = JSON.parse(
      (await req(server, '/api/report-runs/' + run.id + '?status=1')).body,
    );
    assert.equal(status.status, 'queued');
    assert.equal(status.payload, null);
    assert.equal(status.filing_ids, undefined);
  } finally {
    s.close();
  }
});

test('cached German search results retain filing IDs for selected handoff', async () => {
  const store = openAnalysisStore(':memory:');
  try {
    const saved = store.catalog.saveSearch({
      market: 'DE',
      filings: [{
        company: 'Beispiel GmbH',
        title: 'Jahresabschluss',
        information: 'Jahresabschluss 2025',
        date: '2026-03-01',
        url: 'https://www.unternehmensregister.de/de/publication/2025',
      }],
    });
    let offline = false;
    const server = createServer({
      tls: {},
      allowedHosts: new Set(['localhost']),
      rateLimit: 100,
      html: readFileSync(require.resolve('../public/index.html'), 'utf8'),
      analysisStore: store,
      fetcher: async (url) => {
        if (offline) throw Error('Register offline');
        return url.endsWith('/api/search-token')
          ? new Response(JSON.stringify({ token: 'test', expiresAt: Date.now() + 60_000 }))
          : new Response('<table></table>');
      },
    });

    const response = await req(
      server,
      '/api/company-filings?market=DE&company=Beispiel%20GmbH',
    );
    assert.equal(response.status, 200);
    const result = JSON.parse(response.body);
    assert.equal(result.cachedOnly, undefined);
    assert.equal(result.filings[0].filingId, saved.filings[0].filingId);
    offline = true;
    const cachedResponse = await req(
      server,
      '/api/company-filings?market=DE&company=Beispiel%20GmbH',
    );
    assert.equal(cachedResponse.status, 200);
    const cached = JSON.parse(cachedResponse.body);
    assert.equal(cached.cachedOnly, true);
    assert.equal(cached.filings[0].filingId, saved.filings[0].filingId);
    assert.equal(cached.filings[0].companyId, saved.filings[0].companyId);
  } finally {
    store.close();
  }
});

test('selection state cannot restore removed controls or forge filing labels', async () => {
  const { JSDOM } = require('jsdom');
  const store = openAnalysisStore(':memory:');
  try {
    store.catalog.saveSearch({
      market: 'US',
      companies: [fixture('2025'), fixture()],
    });
    const company = companyId('US', cik),
      filing = store.catalog.company(company).filings[0];
    const server = createServer({
      tls: {},
      allowedHosts: new Set(['localhost']),
      rateLimit: 100,
      html: readFileSync(require.resolve('../public/index.html'), 'utf8'),
      analysisStore: store,
    });
    for (const invalid of [
      null,
      [],
      { additionalIds: [false] },
      { primaryId: 'f'.repeat(64) },
    ]) {
      assert.equal(
        (
          await req(
            server,
            `/companies/${company}?state=${encodeURIComponent(JSON.stringify(invalid))}`,
          )
        ).status,
        400,
      );
    }
    const state = {
      primaryId: filing.id,
      additionalIds: [],
      fields: { year: { value: '2026' }, primary: { text: 'Forged filing' } },
    };
    const response = await req(
      server,
      `/companies/${company}?year=2025&state=${encodeURIComponent(JSON.stringify(state))}`,
    );
    const dom = new JSDOM(response.body, {
      url: 'https://localhost/companies/' + company + '?year=2025',
      runScripts: 'outside-only',
    });
    try {
      dom.window.eval(dom.window.document.querySelector('script').textContent);
      assert.equal(dom.window.document.getElementById('year'), null);
      assert.equal(
        dom.window.document.getElementById('primary').value,
        filing.id,
      );
      assert.doesNotMatch(
        dom.window.document.getElementById('primary').selectedOptions[0]
          .textContent,
        /Forged/,
      );
      assert.equal(store.catalog.company(company).reports.length, 0);
    } finally {
      dom.window.close();
    }
  } finally {
    store.close();
  }
});

test('comparison proposals cannot overwrite a newer company-page selection', async () => {
  const { JSDOM } = require('jsdom'),
    store = openAnalysisStore(':memory:');
  try {
    store.catalog.saveSearch({
      market: 'US',
      companies: [fixture('2024'), fixture('2025'), fixture()],
    });
    const company = companyId('US', cik),
      filings = store.catalog.company(company).filings;
    const server = createServer({
      tls: {},
      allowedHosts: new Set(['localhost']),
      rateLimit: 100,
      html: readFileSync(require.resolve('../public/index.html'), 'utf8'),
      analysisStore: store,
    });
    const response = await req(server, '/companies/' + company);
    const dom = new JSDOM(response.body, {
      url: 'https://localhost/companies/' + company,
      runScripts: 'outside-only',
    });
    try {
      const pending = [];
      dom.window.fetch = () => new Promise((resolve) => pending.push(resolve));
      dom.window.eval(dom.window.document.querySelector('script').textContent);
      const primary = dom.window.document.getElementById('primary'),
        prior = dom.window.document.getElementById('prior');
      const change = (input) =>
        input.dispatchEvent(new dom.window.Event('change'));
      const reply = (filing) => ({
        ok: true,
        json: async () => ({ prior: filing }),
      });
      primary.value = filings[0].id;
      change(primary);
      primary.value = filings[1].id;
      change(primary);
      pending[1](reply(filings[2]));
      await new Promise((resolve) => setImmediate(resolve));
      pending[0](reply(filings[1]));
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(prior.value, filings[2].id);
      primary.value = filings[0].id;
      change(primary);
      prior.value = '';
      change(prior);
      pending[2](reply(filings[1]));
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(prior.value, '');
    } finally {
      dom.window.close();
    }
  } finally {
    store.close();
  }
});

test('legacy job links reflect current jobs without overwriting cached filing metadata', () => {
  const directory = mkdtempSync(join(tmpdir(), 'catalog-jobs-')),
    path = join(directory, 'db');
  const store = openAnalysisStore(path);
  const db = new DatabaseSync(path);
  try {
    const result = { market: 'US', companies: [fixture()] };
    store.catalog.saveSearch(result);
    const id = companyId('US', cik),
      before = store.catalog.company(id).filings[0];
    const jobId = '00000000-0000-4000-8000-000000000001';
    db.prepare(`INSERT INTO analysis_jobs
      (id,source_key,market,filing_url,cik,accession,title,form_type,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,'10-K','queued','2026-01-01','2026-01-01')`)
      .run(jobId, 'legacy:company-test', 'US', before.url, cik, before.accession, 'Legacy job title');
    let current = store.catalog.company(id).filings[0];
    assert.equal(current.job_id, jobId);
    assert.equal(current.analysis_status, 'queued');
    assert.equal(current.title, before.title);
    assert.equal(current.filed_at, before.filed_at);
    db.prepare("UPDATE analysis_jobs SET status='complete' WHERE id=?").run(jobId);
    assert.equal(
      store.catalog.company(id).filings[0].analysis_status,
      'complete',
    );
    db.prepare('DELETE FROM analysis_jobs WHERE id=?').run(jobId);
    assert.equal(store.catalog.company(id).filings[0].job_id, null);
  } finally {
    db.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
