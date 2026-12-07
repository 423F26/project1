'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../src/server');
const { openAnalysisStore } = require('../src/analysis-store');
const { seed } = require('../demo/seed');

const root = join(__dirname, '..');
const sourceDir = join(root, 'demo', 'sources');
const NAME = 'GLSB Productions, Inc.';
const PROVENANCE =
  'Illustrative sentiment and manually prepared review of fictional filings; no models were run.';
const expectedScores = [85, 52, 40, 73, 37, 60];
const publisherRequests = [];

test('normal server startup preloads GLSB without a separate command', () => {
  const directory = mkdtempSync(join(tmpdir(), 'glsb-startup-'));
  try {
    const dataDir = join(directory, 'analysis');
    const result = spawnSync(process.execPath, [join(root, 'src', 'server.js')], {
      env: { ...process.env, ALLOWED_HOSTS: 'localhost', RSS_DB_PATH: join(directory, 'rss.sqlite'),
        ANALYSIS_DATA_DIR: dataDir, TLS_KEY_PATH: join(directory, 'no-key'), TLS_CERT_PATH: join(directory, 'no-cert') },
      encoding: 'utf8',
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /no-key/);
    const db = new DatabaseSync(join(dataDir, 'analysis.sqlite'));
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM companies WHERE name=?").get(NAME).n, 2);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM report_runs').get().n, 6);
    } finally { db.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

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
        resolve({ status: this.status, headers: this.headers, body: String(body) });
      },
    });
  });
}

function fetcher(raw) {
  publisherRequests.push(raw);
  const url = new URL(raw);
  if (url.pathname === '/files/company_tickers.json')
    return Promise.resolve(new Response('{}'));
  if (url.pathname === '/api/search-token')
    return Promise.resolve(
      Response.json({ token: 'test-token', expiresAt: Date.now() + 60_000 }),
    );
  if (url.pathname === '/de/suche')
    return Promise.resolve(new Response('<html><body></body></html>'));
  throw new Error(`Unexpected test fetch: ${url.href}`);
}

function amount(text, label) {
  const line = text
    .split('\n')
    .find((entry) => entry.startsWith(`${label}:`));
  assert.ok(line, `Missing financial line: ${label}`);
  const match = /: \(([\d,.]+)\)|: ([\d,.]+)/.exec(line);
  assert.ok(match, `Invalid financial line: ${line}`);
  const value = Number((match[1] || match[2]).replace(',', '.'));
  return match[1] ? -value : value;
}

function verifyStatements(file, labels) {
  const text = readFileSync(join(sourceDir, file), 'utf8');
  assert.ok(text.startsWith(`${NAME} —`));
  assert.match(text, /Fiktive Quelldatei|Fictional source document/);
  const [revenue, cost, gross, expenses, operating, interest, pretax, tax, net] =
    labels.income.map((label) => amount(text, label));
  assert.equal(revenue - cost, gross);
  assert.equal(gross - expenses, operating);
  assert.equal(operating - interest, pretax);
  assert.equal(pretax - tax, net);

  const [cash, receivables, inventory, property, assets, payables, debt, liabilities, equity, total] =
    labels.balance.map((label) => amount(text, label));
  assert.equal(cash + receivables + inventory + property, assets);
  assert.equal(payables + debt, liabilities);
  assert.equal(liabilities + equity, total);
  assert.equal(assets, total);

  const [beginningCash, cashNet, depreciation, receivableChange, inventoryChange, payableChange, operatingCash, capex, debtChange, distributions, netChange, endingCash] =
    labels.cash.map((label) => amount(text, label));
  assert.equal(cashNet + depreciation + receivableChange + inventoryChange + payableChange, operatingCash);
  assert.equal(beginningCash + operatingCash + capex + debtChange + distributions, endingCash);
  assert.equal(beginningCash + netChange, endingCash);
  const [openingEquity, equityNet, equityDistributions, closingEquity] =
    labels.equity.map((label) => amount(text, label));
  assert.equal(openingEquity + equityNet + equityDistributions, closingEquity);
  assert.equal(closingEquity, equity);
}

test('GLSB demo seed is idempotent, searchable in both markets, and serves persistent fictional sources', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'glsb-demo-'));
  const dataDir = join(directory, 'analysis');
  let store;
  let server;
  let offlineServer;
  try {
    const initial = seed({ dataDir, appSourceDir: join(root, 'src'), sourceDir });
    assert.deepEqual(
      seed({ dataDir, appSourceDir: join(root, 'src'), sourceDir }),
      initial,
    );
      assert.notEqual(initial.companies[0], initial.companies[1]);
      assert.equal(initial.reports.length, 6);
      store = openAnalysisStore(join(dataDir, 'analysis.sqlite'));
      const db = new DatabaseSync(join(dataDir, 'analysis.sqlite'));
      try {
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM companies').get().n, 2);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM company_filings').get().n, 6);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM library_documents').get().n, 6);
        const reports = db.prepare('SELECT * FROM report_runs ORDER BY id').all();
        assert.equal(reports.length, 6);
        assert.deepEqual(new Set(reports.map((report) => report.primary_id)), new Set(initial.filings));
        for (const [index, report] of reports.entries()) {
          const payload = JSON.parse(report.payload);
          assert.equal(report.pipeline_version, 2);
          assert.equal(payload.version, 2);
          assert.equal(payload.preprocessing.status, 'illustrative');
          assert.ok(payload.filings.every((filing) =>
            /^[a-f0-9]{64}$/.test(filing.source.sha256) &&
            ['en', 'de'].includes(filing.source.language)));
          const reviewedDocuments = payload.filings.map((filing) =>
            JSON.parse(readFileSync(join(dataDir, 'library', `${filing.id}.anchors.json`), 'utf8')),
          );
          assert.equal(report.status, 'complete');
          assert.equal(payload.reviewMethod, 'manual');
          assert.deepEqual(payload.coverage, {
            reviewed: reviewedDocuments.reduce((sum, anchors) => sum + anchors.length, 0),
            total: reviewedDocuments.reduce((sum, anchors) => sum + anchors.length, 0),
            rejected: 0,
            complete: true,
          });
          assert.equal(payload.score, expectedScores[index]);
          assert.ok(payload.limits.en.includes(PROVENANCE));
          assert.ok(payload.findings.length);
          for (const key of ['summary', 'changes', 'findings', 'risks'])
            for (const item of payload[key])
              for (const evidence of item.evidence || []) {
                const source = JSON.parse(
                  readFileSync(
                    join(dataDir, 'library', `${evidence.filingId}.anchors.json`),
                    'utf8',
                  ),
                );
                assert.ok(
                  source.find((anchor) => anchor.id === evidence.anchor)?.text.includes(evidence.quote),
                  `Invalid evidence in ${report.id}: ${evidence.quote}`,
                );
              }
          if (payload.sentimentExamples) {
            assert.equal(payload.sentimentExamples.provenance, PROVENANCE);
            assert.equal(payload.sentimentExamples.model, null);
            assert.equal(payload.sentimentExamples.coverage.complete_extraction, false);
            for (const passage of payload.sentimentExamples.passages) {
              assert.ok(passage.sentiment.label);
              assert.deepEqual(
                Object.keys(passage.sentiment.scores).sort(),
                ['negative', 'neutral', 'positive'],
              );
              assert.ok(Math.abs(Object.values(passage.sentiment.scores).reduce((a, b) => a + b, 0) - 1) < 0.000001);
              assert.ok(passage.evidence.every((item) => item.quote && item.anchor));
            }
          }
        }
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM company_filings WHERE url LIKE 'https://%' OR cik<>'' OR accession<>''").get().n, 0);
    } finally {
      db.close();
    }
    store.close();
    store = openAnalysisStore(join(dataDir, 'analysis.sqlite'));

    const us = store.catalog.defaultReportSelection(initial.companies[0]);
    const de = store.catalog.defaultReportSelection(initial.companies[1]);
    for (const selected of [us, de]) {
      const primary = store.catalog.filing(selected.primaryId);
      const prior = store.catalog.filing(selected.priorId);
      assert.equal(primary.form_type, 'ANNUAL');
      assert.equal(primary.report_date, '2025-12-31');
      assert.equal(prior.report_date, '2024-12-31');
      assert.equal(primary.company_id, prior.company_id);
      assert.throws(
        () => store.catalog.enqueueReport({ companyId: primary.company_id, primaryId: primary.id }),
        /static and cannot be run/,
      );
    }

    server = createServer({
      tls: {},
      allowedHosts: new Set(['localhost']),
      rateLimit: 100,
      html: readFileSync(join(root, 'public', 'index.html'), 'utf8'),
      analysisStore: store,
      analysisDataDir: dataDir,
      fetcher,
    });
    for (const market of ['US', 'DE']) {
      const response = await request(
        server,
        `/api/company-filings?market=${market}&company=${encodeURIComponent(NAME)}&formType=any`,
      );
      assert.equal(response.status, 200);
      const results = JSON.parse(response.body);
      const match =
        market === 'US'
          ? results.companies.find((company) => company.name === NAME)
          : results.filings.find((filing) => filing.company === NAME);
      assert.ok(match, `Exact-name ${market} search did not return the seed`);
      assert.equal(match.companyId, initial.companies[market === 'US' ? 0 : 1]);

      const requestsBeforeBrowse = publisherRequests.length;
      for (const lang of ['en', 'de']) {
        const page = await request(
          server,
          `/companies/${match.companyId}?lang=${lang}`,
        );
        assert.equal(page.status, 200);
        assert.match(page.body, new RegExp(`<html lang="${lang}">`));
        assert.match(page.body, /Saved reports|Gespeicherte Berichte/);
        assert.match(page.body, /id="run" class="primary-action" disabled type="submit">/);
        const score = market === 'US' ? 40 : 60;
        assert.match(
          page.body,
          lang === 'de'
            ? new RegExp(`Vorläufiger Bias-Score für das erfasste Material: ${score}/100`)
            : new RegExp(`Preliminary bias score for covered material: ${score}/100`),
        );
        assert.ok(page.body.includes(PROVENANCE));
        assert.match(
          page.body,
          lang === 'de'
            ? /Die manuelle Prüfung kann Bias übersehen/
            : /Manual review may miss bias/,
        );
        if (market === 'DE' && lang === 'de')
          assert.match(
            page.body,
            /class="report-value">Zahlungsmittel 17; Verbindlichkeiten 10; Darlehen 19 <span>Mio\. EUR<\/span>/,
          );
        assert.match(page.body, new RegExp(`/documents/[a-f0-9]{64}\\?report=[a-f0-9-]{36}&amp;sourceHash=[a-f0-9]{64}&amp;lang=${lang}`));
        if (market === 'US') assert.doesNotMatch(page.body, /CIK/);
      }
      const annualReview = await request(
        server,
        `/companies/${match.companyId}?report=${market === 'US' ? initial.reports[1] : initial.reports[4]}&lang=en`,
      );
      assert.equal(annualReview.status, 200);
      assert.ok(annualReview.body.includes(PROVENANCE));
      assert.match(annualReview.body, /Illustrative example/);
      const exampleUrl = /Illustrative example.*?<blockquote>.*?<\/blockquote><p class="muted"><a href="([^"]+)"/s.exec(annualReview.body)[1]
        .replaceAll('&amp;', '&');
      const exampleViewer = await request(server, exampleUrl);
      assert.equal(exampleViewer.status, 200);
      assert.match(exampleViewer.body, /Illustrative sentiment example/);
      assert.match(
        annualReview.body,
        /Probabilities: positive 0\.86 · negative 0\.03 · neutral 0\.11/,
      );
      if (market === 'US') {
        assert.match(annualReview.body, /0\.86\/0\.03\/0\.11/);
        assert.match(annualReview.body, /Preliminary bias score for covered material: 52\/100/);
      } else {
        assert.match(annualReview.body, /0\.86\/0\.03\/0\.11/);
        assert.match(annualReview.body, /0\.04\/0\.04\/0\.92/);
        assert.match(annualReview.body, /Tone is not a verdict/);
      }
      assert.equal(publisherRequests.length, requestsBeforeBrowse);
    }

    offlineServer = createServer({
      tls: {},
      allowedHosts: new Set(['localhost']),
      rateLimit: 100,
      html: readFileSync(join(root, 'public', 'index.html'), 'utf8'),
      analysisStore: store,
      analysisDataDir: dataDir,
      fetcher: async () => {
        throw new Error('publisher unavailable');
      },
    });
    for (const market of ['US', 'DE']) {
      const response = await request(
        offlineServer,
        `/api/company-filings?market=${market}&company=${encodeURIComponent(NAME)}&formType=any`,
      );
      assert.equal(response.status, 200);
      const results = JSON.parse(response.body);
      const match =
        market === 'US'
          ? results.companies.find((company) => company.name === NAME)
          : results.filings.find((filing) => filing.company === NAME);
      assert.ok(match, `Offline exact-name ${market} search did not return the seed`);
      assert.equal(match.companyId, initial.companies[market === 'US' ? 0 : 1]);
    }

    const germanInterim = store.catalog.company(initial.companies[1]).filings.find(
      (filing) => filing.form_type === 'INTERIM',
    );
    for (const lang of ['en', 'de']) {
      const source = await request(
        server,
        `/documents/${germanInterim.id}?lang=${lang}`,
      );
      assert.equal(source.status, 200);
      assert.match(source.body, new RegExp(`<html lang="${lang}">`));
      assert.match(source.body, /Fiktiver Zwischenabschluss/);
      assert.match(source.body, /Sprache|Language/);
    }
    const finalDb = new DatabaseSync(join(dataDir, 'analysis.sqlite'), {
      readOnly: true,
    });
    try {
      assert.equal(finalDb.prepare('SELECT COUNT(*) AS n FROM analysis_jobs').get().n, 0);
      assert.equal(finalDb.prepare('SELECT COUNT(*) AS n FROM report_runs').get().n, 6);
    } finally {
      finalDb.close();
    }
  } finally {
    server?.close();
    offlineServer?.close();
    store?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('all six fictional financial statements reconcile their income, balance, cash, and equity totals', () => {
  const us = {
    income: ['Revenue', 'Cost of production', 'Gross profit', 'Total operating expenses', 'Operating income', 'Interest expense', 'Income before income taxes', 'Income tax expense', 'Net income'],
    balance: ['Cash and cash equivalents', 'Accounts receivable', 'Inventory', 'Property and equipment, net', 'Total assets', 'Accounts payable', 'Debt', 'Total liabilities', "Total shareholders' equity", "Total liabilities and shareholders' equity"],
    cash: ['Beginning cash', 'Net income', 'Depreciation expense', 'Increase in accounts receivable', 'Increase in inventory', 'Increase in accounts payable', 'Net cash provided by operating activities', 'Purchases of property and equipment', 'Repayment of debt', 'Shareholder distributions', 'Net increase in cash', 'Ending cash'],
    equity: ["Beginning shareholders' equity", 'Net income', 'Shareholder distributions', "Ending shareholders' equity"],
  };
  const de = {
    income: ['Umsatzerlöse', 'Materialaufwand', 'Rohergebnis', 'Summe der betrieblichen Aufwendungen', 'Betriebsergebnis', 'Zinsaufwand', 'Ergebnis vor Steuern', 'Steueraufwand', 'Jahresüberschuss'],
    balance: ['Zahlungsmittel', 'Forderungen aus Lieferungen und Leistungen', 'Vorräte', 'Sachanlagen, netto', 'Bilanzsumme', 'Verbindlichkeiten aus Lieferungen und Leistungen', 'Darlehen', 'Summe der Verbindlichkeiten', 'Eigenkapital', 'Summe der Verbindlichkeiten und des Eigenkapitals'],
    cash: ['Zahlungsmittel zu Periodenbeginn', 'Jahresüberschuss', 'Abschreibungen', 'Zunahme der Forderungen', 'Zunahme der Vorräte', 'Zunahme der Verbindlichkeiten aus Lieferungen und Leistungen', 'Nettozahlungsmittel aus betrieblicher Tätigkeit', 'Investitionen in Sachanlagen', 'Tilgung von Darlehen', 'Ausschüttungen', 'Zunahme der Zahlungsmittel', 'Zahlungsmittel zum Periodenende'],
    equity: ['Eigenkapital zu Periodenbeginn', 'Jahresüberschuss', 'Ausschüttungen', 'Eigenkapital zum Periodenende'],
  };
  for (const file of ['us-annual-2024.txt', 'us-annual-2025.txt', 'us-interim-2026.txt'])
    verifyStatements(file, us);
  for (const file of ['de-annual-2024.txt', 'de-annual-2025.txt', 'de-interim-2026.txt'])
    verifyStatements(file, de);
});

test('seed refuses source changes even when every quoted passage is unchanged', () => {
  const directory = mkdtempSync(join(tmpdir(), 'glsb-source-change-'));
  try {
    const sources = join(directory, 'sources');
    cpSync(sourceDir, sources, { recursive: true });
    const path = join(sources, 'us-annual-2024.txt');
    writeFileSync(path, readFileSync(path, 'utf8').replace('Retained earnings: 32', 'Retained earnings: 33'));
    assert.throws(() => seed({ dataDir: join(directory, 'analysis'), sourceDir: sources }), /Unsafe or incomplete fictional source/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('seed preserves quota-pruned report and remains restartable', () => {
  const directory = mkdtempSync(join(tmpdir(), 'glsb-pruned-'));
  try {
    const initial = seed({ dataDir: directory });
    const db = new DatabaseSync(join(directory, 'analysis.sqlite'));
    try {
      db.prepare("UPDATE report_runs SET payload=NULL,artifact_bytes=0,status='unavailable',stage='pruned',error='Saved report pruned by storage quota.' WHERE id=?").run(initial.reports[0]);
    } finally {
      db.close();
    }
    assert.deepEqual(seed({ dataDir: directory }), initial);
    const check = new DatabaseSync(join(directory, 'analysis.sqlite'));
    try {
      assert.equal(check.prepare('SELECT status FROM report_runs WHERE id=?').get(initial.reports[0]).status, 'unavailable');
    } finally {
      check.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('seed upgrades recognized v1 files, retries an interrupted migration, and repeats cleanly', () => {
  const directory = mkdtempSync(join(tmpdir(), 'glsb-upgrade-'));
  const dataDir = join(directory, 'analysis');
  try {
    const initial = seed({ dataDir });
    const library = join(dataDir, 'library');
    const db = new DatabaseSync(join(dataDir, 'analysis.sqlite'));
    try {
      for (const [index, file] of [
        'us-annual-2024.txt',
        'us-annual-2025.txt',
        'us-interim-2026.txt',
        'de-annual-2024.txt',
        'de-annual-2025.txt',
        'de-interim-2026.txt',
      ].entries()) {
        const source = readFileSync(join(sourceDir, file), 'utf8');
        const sections = source.trim().split(/\n\s*\n/);
        const legacy = `${sections.slice(0, -1).join('\n\n')}\n`;
        const legacyAnchors = legacy
          .trim()
          .split(/\n\s*\n/)
          .map((section, anchorIndex) => ({
            id: `section-${anchorIndex}`,
            reference: `Section ${anchorIndex + 1}`,
            text: section.replace(/\s+/g, ' ').trim(),
            period: [
              '2024-12-31',
              '2025-12-31',
              '2026-06-30',
              '2024-12-31',
              '2025-12-31',
              '2026-06-30',
            ][index],
          }));
        const anchorBytes = Buffer.from(`${JSON.stringify(legacyAnchors, null, 2)}\n`);
        writeFileSync(join(library, `${initial.filings[index]}.source`), legacy);
        writeFileSync(join(library, `${initial.filings[index]}.anchors.json`), anchorBytes);
        db.prepare('UPDATE library_documents SET artifact_bytes=? WHERE filing_id=?')
          .run(Buffer.byteLength(legacy) + anchorBytes.length, initial.filings[index]);
      }
      db.exec(`
        DROP TABLE glsb_seed_migrations;
        ALTER TABLE report_runs DROP COLUMN pipeline_version;
        ALTER TABLE report_runs DROP COLUMN upload_ids;
        UPDATE library_documents SET provenance='{"fictional":true,"local":true,"documents":[]}';
      `);
    } finally {
      db.close();
    }

    const interruptedSources = join(directory, 'interrupted-sources');
    cpSync(sourceDir, interruptedSources, { recursive: true });
    const lastSource = join(interruptedSources, 'de-interim-2026.txt');
    writeFileSync(lastSource, `${readFileSync(lastSource, 'utf8')}Unrecognized change.\n`);
    assert.throws(
      () => seed({ dataDir, sourceDir: interruptedSources }),
      /Unsafe or incomplete fictional source/,
    );
    assert.match(
      readFileSync(join(library, `${initial.filings[0]}.source`), 'utf8'),
      /Management commentary/,
    );
    assert.doesNotMatch(
      readFileSync(join(library, `${initial.filings[5]}.source`), 'utf8'),
      /Managementkommentar/,
    );

    assert.deepEqual(seed({ dataDir }), initial);
    assert.deepEqual(seed({ dataDir }), initial);
    const check = new DatabaseSync(join(dataDir, 'analysis.sqlite'), { readOnly: true });
    try {
      assert.deepEqual(
        check.prepare('SELECT version FROM glsb_seed_migrations ORDER BY version').all()
          .map(({ version }) => version),
        [1, 2],
      );
      assert.equal(check.prepare('SELECT COUNT(*) AS n FROM report_runs').get().n, 6);
    } finally {
      check.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('seed refuses an unrelated change to a known static report ID', () => {
  const directory = mkdtempSync(join(tmpdir(), 'glsb-report-conflict-'));
  try {
    const initial = seed({ dataDir: directory });
    const db = new DatabaseSync(join(directory, 'analysis.sqlite'));
    try {
      db.prepare("UPDATE report_runs SET payload='{}' WHERE id=?").run(initial.reports[0]);
    } finally {
      db.close();
    }
    assert.throws(() => seed({ dataDir: directory }), /conflicting report_runs/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('static sentiment examples keep probabilities, labels, exact source quotes, and caveats', () => {
  const reports = JSON.parse(readFileSync(join(root, 'demo', 'reports.json'), 'utf8'));
  const [misleadingCost, payables, accurateCost] =
    reports[4].payload.sentimentExamples.passages;
  assert.deepEqual(misleadingCost.sentiment, {
    label: 'positive',
    scores: { positive: 0.86, negative: 0.03, neutral: 0.11 },
  });
  assert.deepEqual(payables.sentiment, {
    label: 'neutral',
    scores: { positive: 0.04, negative: 0.04, neutral: 0.92 },
  });
  assert.equal(accurateCost.sentiment.label, 'negative');
  assert.equal(
    reports[4].payload.findings.some((finding) =>
      finding.evidence.some((item) =>
        item.quote.includes('Der Materialaufwand stieg tatsächlich'),
      ),
    ),
    false,
  );
  assert.equal(reports[1].payload.sentimentExamples.passages[0].sentiment.label, 'positive');
  assert.ok(reports[1].payload.limits.en.includes('tone is not a bias verdict'));
  assert.equal(
    reports[1].payload.findings.some((finding) =>
      finding.evidence.some((item) =>
        item.quote.startsWith('Revenue increased from 100 million USD'),
      ),
    ),
    false,
  );
  assert.ok(reports[4].payload.limits.en.includes('Tone is not a verdict.'));
  assert.ok(reports[4].payload.limits.de.includes('Der Ton ist kein Urteil.'));
  assert.ok(reports[4].payload.limits.en.includes(PROVENANCE));
});
