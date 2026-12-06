'use strict';

const { createHash } = require('node:crypto');
const {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} = require('node:fs');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const NAME = 'GLSB Productions, Inc.';
const SEEDED_AT = '2026-12-06T00:00:00.000Z';
const SOURCE_DIR = join(__dirname, 'sources');
const APP_SOURCE_DIR = process.env.APP_SOURCE_DIR || join(__dirname, '..', 'src');
const reviewedSources = {
  'us-annual-2024.txt': 'f50ae6abdc465a2eb6c87615283b839638ad63d2c723fcf80fd8ec35d00cb561',
  'us-annual-2025.txt': '8fc8e232f15b0c5b6775bd909affc6a62db5a2d2f21ad702d426b80d3207f72b',
  'us-interim-2026.txt': '9f0e80a61acfbb967c81056f28f605e9585116b614c2720a9f3ddc9b8e809e77',
  'de-annual-2024.txt': 'a2b4c2a0e2bbebefc3ad245fe455958b1b382defe04c7f62421ac814c50e6559',
  'de-annual-2025.txt': 'ea6f0966c544eb4a24885b610c77df91da192b27ae327726f0f1fb60d3108fa3',
  'de-interim-2026.txt': 'bceb538731ec6d8424bb2632a096ffbaf32567ffd5a359a004450c7dfda0b595',
};
const sha256 = (value) =>
  createHash('sha256').update(value).digest('hex');
const usCompanyId = `us-local-${sha256(`US\0${NAME}`)}`;
const deIdentity = `local-fictional:${NAME}`;
const deCompanyId = `de-${sha256(deIdentity.normalize('NFC').trim())}`;

const filings = [
  {
    market: 'US',
    companyId: usCompanyId,
    identity: '',
    code: 'annual-2024',
    file: 'us-annual-2024.txt',
    form: 'ANNUAL',
    filedAt: '2025-03-15',
    reportDate: '2024-12-31',
    title: 'Fictional annual financial statements — year ended December 31, 2024',
  },
  {
    market: 'US',
    companyId: usCompanyId,
    identity: '',
    code: 'annual-2025',
    file: 'us-annual-2025.txt',
    form: 'ANNUAL',
    filedAt: '2026-03-15',
    reportDate: '2025-12-31',
    title: 'Fictional annual financial statements — year ended December 31, 2025',
  },
  {
    market: 'US',
    companyId: usCompanyId,
    identity: '',
    code: 'interim-2026',
    file: 'us-interim-2026.txt',
    form: 'INTERIM',
    filedAt: '2026-08-14',
    reportDate: '2026-06-30',
    title: 'Fictional interim financial statements — six months ended June 30, 2026',
  },
  {
    market: 'DE',
    companyId: deCompanyId,
    identity: deIdentity,
    code: 'annual-2024',
    file: 'de-annual-2024.txt',
    form: 'ANNUAL',
    filedAt: '2025-05-31',
    reportDate: '2024-12-31',
    title: 'Fiktiver Jahresabschluss — Geschäftsjahr 2024',
  },
  {
    market: 'DE',
    companyId: deCompanyId,
    identity: deIdentity,
    code: 'annual-2025',
    file: 'de-annual-2025.txt',
    form: 'ANNUAL',
    filedAt: '2026-05-31',
    reportDate: '2025-12-31',
    title: 'Fiktiver Jahresabschluss — Geschäftsjahr 2025',
  },
  {
    market: 'DE',
    companyId: deCompanyId,
    identity: deIdentity,
    code: 'interim-2026',
    file: 'de-interim-2026.txt',
    form: 'INTERIM',
    filedAt: '2026-08-31',
    reportDate: '2026-06-30',
    title: 'Fiktiver Zwischenabschluss — sechs Monate bis zum 30. Juni 2026',
  },
];

function exactRow(db, table, keySets, columns, values) {
  const where = keySets
    .map((keys) => `(${keys.map((key) => `${key}=?`).join(' AND ')})`)
    .join(' OR ');
  const existing = db
    .prepare(`SELECT * FROM ${table} WHERE ${where}`)
    .all(...keySets.flatMap((keys) => keys.map((key) => values[columns.indexOf(key)])));
  if (existing.length) {
    const row = existing[0];
    if (
      existing.length !== 1 ||
      columns.some((column, i) => row[column] !== values[i])
    )
      throw new Error(`Refusing to overwrite conflicting ${table} seed data.`);
    return;
  }
  db.prepare(
    `INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
  ).run(...values);
}

function ensureFile(path, content) {
  if (existsSync(path)) {
    if (!readFileSync(path).equals(content))
      throw new Error(`Refusing to overwrite a different demo artifact: ${path}`);
    return;
  }
  writeFileSync(path, content, { flag: 'wx', mode: 0o600 });
}

function seed({
  dataDir = process.env.ANALYSIS_DATA_DIR || join(__dirname, '..', 'data', 'analysis'),
  appSourceDir = APP_SOURCE_DIR,
  sourceDir = SOURCE_DIR,
} = {}) {
  mkdirSync(dataDir, { recursive: true });
  const library = join(dataDir, 'library');
  mkdirSync(library, { recursive: true });
  const db = new DatabaseSync(join(dataDir, 'analysis.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
    db.exec(readFileSync(join(appSourceDir, 'analysis-schema.sql'), 'utf8'));
    if (
      !db
        .prepare('PRAGMA table_info(company_filings)')
        .all()
        .some((column) => column.name === 'source_description')
    )
      db.exec(
        "ALTER TABLE company_filings ADD COLUMN source_description TEXT NOT NULL DEFAULT ''",
      );
    const result = {
      companies: [usCompanyId, deCompanyId],
      filings: filings.map((filing) => sha256(`${filing.market}:local-fictional:${filing.code}`)),
      reports: JSON.parse(readFileSync(join(__dirname, 'reports.json'), 'utf8')).map((report) => report.id),
    };
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='glsb_seed_complete'").get())
      return result;

    const documents = filings.map((filing) => {
      const source = readFileSync(join(sourceDir, filing.file));
      const text = source.toString('utf8');
      if (
        sha256(source) !== reviewedSources[filing.file] ||
        !text.startsWith(`${NAME} —`) ||
        !/Fiktive Quelldatei|Fictional source document/.test(text) ||
        /https?:\/\/|\bCIK\b|\bSEC\b|\bUnternehmensregister\b/i.test(text)
      )
        throw new Error(`Unsafe or incomplete fictional source: ${filing.file}`);
      const anchors = text
        .trim()
        .split(/\n\s*\n/)
        .map((section, index) => ({
          id: `section-${index}`,
          reference: `Section ${index + 1}`,
          text: section.replace(/\s+/g, ' ').trim(),
          period: filing.reportDate,
        }));
      const anchorBytes = Buffer.from(`${JSON.stringify(anchors, null, 2)}\n`);
      const sourceKey = `${filing.market}:local-fictional:${filing.code}`;
      const id = sha256(sourceKey);
      ensureFile(join(library, `${id}.source`), source);
      ensureFile(join(library, `${id}.anchors.json`), anchorBytes);
      return {
        ...filing,
        id,
        sourceKey,
        url: `/documents/${id}?lang=${filing.market === 'DE' ? 'de' : 'en'}`,
        anchors,
        provenance: JSON.stringify({ fictional: true, local: true, documents: [] }),
        artifactBytes: source.length + anchorBytes.length,
      };
    });
    const reports = JSON.parse(readFileSync(join(__dirname, 'reports.json'), 'utf8'));
    const documentsById = new Map(documents.map((document) => [document.id, document]));
    if (reports.length !== 6 || new Set(
      reports.map((report) => report.payload.filings.find((filing) => filing.role === 'primary')?.id),
    ).size !== 6)
      throw new Error('Expected one static review for each demo source document.');
    for (const report of reports) {
      const reviewedDocuments = report.payload.filings.map((filing) => documentsById.get(filing.id));
      const sections = reviewedDocuments.reduce(
        (count, document) => count + (document?.anchors.length || 0),
        0,
      );
      if (
        !/^[a-f0-9-]{36}$/.test(report.id) ||
        reviewedDocuments.some((document) => !document || document.market !== report.market) ||
        report.payload.reviewMethod !== 'manual' ||
        report.payload.coverage?.complete !== true ||
        report.payload.coverage.reviewed !== sections ||
        report.payload.coverage.total !== sections ||
        report.payload.findings.length !== 0 ||
        report.payload.score !== 100 ||
        report.payload.scoreGate !== 'preliminary'
      )
        throw new Error(`Invalid manually reviewed demo report: ${report.id}`);
      for (const key of ['summary', 'changes', 'findings', 'risks'])
        for (const item of report.payload[key]) {
          if (
            item.text &&
            (typeof item.text.en !== 'string' || typeof item.text.de !== 'string')
          )
            throw new Error(`Demo report ${report.id} is missing bilingual ${key} text.`);
          for (const evidence of item.evidence || []) {
            const anchor = documentsById
              .get(evidence.filingId)
              ?.anchors.find(({ id }) => id === evidence.anchor);
            if (!anchor?.text.includes(evidence.quote))
              throw new Error(`Demo report ${report.id} has invalid source evidence.`);
          }
        }
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      for (const company of [
        { id: usCompanyId, market: 'US', identity: '', name: NAME, ticker: '' },
        {
          id: deCompanyId,
          market: 'DE',
          identity: deIdentity,
          name: NAME,
          ticker: '',
        },
      ])
        exactRow(
          db,
          'companies',
          [['id'], ['market', 'identity']],
          ['id', 'market', 'identity', 'name', 'ticker'],
          Object.values(company),
        );

      for (const filing of documents) {
        exactRow(
          db,
          'company_filings',
          [['id'], ['source_key']],
          [
            'id',
            'company_id',
            'source_key',
            'market',
            'url',
            'cik',
            'accession',
            'title',
            'form_type',
            'filed_at',
            'report_date',
            'source_description',
          ],
          [
            filing.id,
            filing.companyId,
            filing.sourceKey,
            filing.market,
            filing.url,
            '',
            '',
            filing.title,
            filing.form,
            filing.filedAt,
            filing.reportDate,
            '',
          ],
        );
        exactRow(
          db,
          'library_documents',
          [['filing_id']],
          [
            'filing_id',
            'kind',
            'source_path',
            'anchors_path',
            'provenance',
            'artifact_bytes',
            'created_at',
          ],
          [
            filing.id,
            'text',
            `${filing.id}.source`,
            `${filing.id}.anchors.json`,
            filing.provenance,
            filing.artifactBytes,
            SEEDED_AT,
          ],
        );
      }
      for (const report of reports) {
        const primary = report.payload.filings.find((filing) => filing.role === 'primary');
        const prior = report.payload.filings.find((filing) => filing.role === 'prior');
        const payload = JSON.stringify(report.payload);
        const existing = db.prepare('SELECT * FROM report_runs WHERE id=?').get(report.id);
        if (
          existing?.status === 'unavailable' && existing.stage === 'pruned' &&
          existing.payload === null && existing.artifact_bytes === 0 &&
          existing.company_id === documentsById.get(primary.id).companyId &&
          existing.primary_id === primary.id && existing.prior_id === (prior?.id || null) &&
          existing.filing_ids === JSON.stringify(report.payload.filings.map(({ id }) => id)) &&
          existing.created_at === report.createdAt
        ) continue;
        exactRow(
          db,
          'report_runs',
          [['id']],
          [
            'id',
            'company_id',
            'primary_id',
            'prior_id',
            'filing_ids',
            'status',
            'stage',
            'error',
            'created_at',
            'completed_at',
            'payload',
            'artifact_bytes',
          ],
          [
            report.id,
            documentsById.get(primary.id).companyId,
            primary.id,
            prior?.id || null,
            JSON.stringify(report.payload.filings.map(({ id }) => id)),
            'complete',
            'finished',
            '',
            report.createdAt,
            report.createdAt,
            payload,
            Buffer.byteLength(payload),
          ],
        );
      }
      db.exec('CREATE TABLE glsb_seed_complete (completed INTEGER NOT NULL)');
      db.exec('INSERT INTO glsb_seed_complete VALUES (1)');
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return result;
  } finally {
    db.close();
  }
}

if (require.main === module) {
  const result = seed();
  console.log(
    `Seeded ${result.companies.length} fictional companies, ${result.filings.length} source documents, and ${result.reports.length} reviewed reports.`,
  );
}

module.exports = { seed };
