'use strict';

const { createHash, randomUUID } = require('node:crypto');
const {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} = require('node:fs');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const NAME = 'GLSB Productions, Inc.';
const SEEDED_AT = '2026-12-06T00:00:00.000Z';
const LEGACY_PROVENANCE = JSON.stringify({ fictional: true, local: true, documents: [] });
const PROVENANCE =
  'Illustrative sentiment and manually prepared review of fictional filings; no models were run.';
const SOURCE_DIR = join(__dirname, 'sources');
const APP_SOURCE_DIR = process.env.APP_SOURCE_DIR || join(__dirname, '..', 'src');
const reviewedSources = {
  'us-annual-2024.txt': '2080269ef15eed6b5dfcbec3a606401c53e2ee513ff446ec5eb035953497f21e',
  'us-annual-2025.txt': '3d26ef1cd136b3e1c55ebd36357e4e4cb94afcabdfe4bc9485d04f7cc7b98d0d',
  'us-interim-2026.txt': '58eca14e946c516da07a46ba89a1caaeed36a670840ee027923cbaf2e1f983ce',
  'de-annual-2024.txt': '59d5045c5ed3f27608db7243060380c9ab066f8c7946e1a8242d1b15efc5182d',
  'de-annual-2025.txt': 'dd343fa460f78dc8876773a6e5044640308dc2c7c3d128608a2445738dbb4804',
  'de-interim-2026.txt': '71915b476867e04038923099492458f8b9a1e457ae242257992a34be397cd5a4',
};
const legacySources = {
  'us-annual-2024.txt': 'f50ae6abdc465a2eb6c87615283b839638ad63d2c723fcf80fd8ec35d00cb561',
  'us-annual-2025.txt': '8fc8e232f15b0c5b6775bd909affc6a62db5a2d2f21ad702d426b80d3207f72b',
  'us-interim-2026.txt': '9f0e80a61acfbb967c81056f28f605e9585116b614c2720a9f3ddc9b8e809e77',
  'de-annual-2024.txt': 'a2b4c2a0e2bbebefc3ad245fe455958b1b382defe04c7f62421ac814c50e6559',
  'de-annual-2025.txt': 'ea6f0966c544eb4a24885b610c77df91da192b27ae327726f0f1fb60d3108fa3',
  'de-interim-2026.txt': 'bceb538731ec6d8424bb2632a096ffbaf32567ffd5a359a004450c7dfda0b595',
};
const legacyReports = {
  '00000000-0000-4000-8000-000000000001': '6bf118f42d107a5e99ebf71c96cff1f0d705e7d52b1f50ec4640e7fd77c09c73',
  '00000000-0000-4000-8000-000000000002': 'e6c1b5b6eff206d890a9a08a3f25d10d83d7054e46da9010b5b409ecb3da564f',
  '00000000-0000-4000-8000-000000000003': 'a968460b3fa9cf1f2184bdaa45e56508951fdae67833559c6daae87632311352',
  '00000000-0000-4000-8000-000000000004': '37bd34a85ab36ddb32a91c5d2fc65f790c0cba356e1a13de1fec449d7b517051',
  '00000000-0000-4000-8000-000000000005': '0affa978463951c9f114262263c225cbf9ed7b198492446b66aa97ef3aba954c',
  '00000000-0000-4000-8000-000000000006': 'e5336bfc4c218ae4554527d50de4aa6c52a6f1e049691a1fde65f9dd546ae0cc',
};
const reviewedReports = {
  '00000000-0000-4000-8000-000000000001': '6f43d251c622a1a7757973dec8f5e2fa9c1ea112d480fe3992c7eadd33af1e8c',
  '00000000-0000-4000-8000-000000000002': '1a33a04a3c27a9cca30226ac97b19dd07e63884ff8e2aae1fb9a197b514e46db',
  '00000000-0000-4000-8000-000000000003': '215cfa986629989b8ce0ebfcbe872aa199fda0e0bdd774c131f5454b2674d9cf',
  '00000000-0000-4000-8000-000000000004': 'c5dffb8da8fd4f84008064b07fa6ad1d3db3090f8546f82875f136449ab8777e',
  '00000000-0000-4000-8000-000000000005': '8e4a0be7b0756454173a0cb003502b2d68603f7cf8fa54471242bf6de7e30931',
  '00000000-0000-4000-8000-000000000006': '1518ac5b3bab343c9875c16505a357394d54d5a3d09c730025dca1285e74f591',
};
const sha256 = (value) =>
  createHash('sha256').update(value).digest('hex');
const SEED_HASHES = {
  1: sha256(JSON.stringify({ sources: legacySources, reports: legacyReports })),
  2: sha256(JSON.stringify({ sources: reviewedSources, reports: reviewedReports })),
};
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

function anchorsFor(text, filing) {
  return text
    .trim()
    .split(/\n\s*\n/)
    .map((section, index) => ({
      id: `section-${index}`,
      reference: `Section ${index + 1}`,
      text: section.replace(/\s+/g, ' ').trim(),
      period: filing.reportDate,
    }));
}

function fileBytes(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
}

function ensureVersionedFile(path, content, legacyContent) {
  if (!existsSync(path)) {
    writeFileSync(path, content, { flag: 'wx', mode: 0o600 });
    return;
  }
  const existing = readFileSync(path);
  if (existing.equals(content)) return;
  if (!legacyContent || !existing.equals(legacyContent))
    throw new Error(`Refusing to overwrite a different demo artifact: ${path}`);
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, content, { flag: 'wx', mode: 0o600 });
  renameSync(temporary, path);
}

function exactVersionedRow(db, filing, legacyArtifactBytes) {
  const columns = [
    'filing_id',
    'kind',
    'source_path',
    'anchors_path',
    'provenance',
    'artifact_bytes',
    'created_at',
  ];
  const values = [
    filing.id,
    'text',
    `${filing.id}.source`,
    `${filing.id}.anchors.json`,
    filing.provenance,
    filing.artifactBytes,
    SEEDED_AT,
  ];
  const existing = db
    .prepare('SELECT * FROM library_documents WHERE filing_id=?')
    .get(filing.id);
  if (!existing) {
    db.prepare(
      `INSERT INTO library_documents (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
    ).run(...values);
    return;
  }
  if (
    columns.some(
      (column, index) =>
        column !== 'artifact_bytes' && existing[column] !== values[index] &&
        !(column === 'provenance' && existing.provenance === LEGACY_PROVENANCE),
    ) ||
    ![legacyArtifactBytes, filing.artifactBytes].includes(existing.artifact_bytes)
  )
    throw new Error('Refusing to overwrite conflicting library_documents seed data.');
  if (existing.artifact_bytes !== filing.artifactBytes || existing.provenance !== filing.provenance)
    db.prepare('UPDATE library_documents SET artifact_bytes=?, provenance=? WHERE filing_id=?')
      .run(filing.artifactBytes, filing.provenance, filing.id);
}

function calculatedScore(findings) {
  let minor = 0;
  let other = 0;
  for (const finding of findings) {
    if (
      ![0, 1, 2, 3].includes(finding.language) ||
      ![0, 1, 2, 3].includes(finding.steering) ||
      ![0, 1, 2, 3].includes(finding.importance) ||
      !['supported finding', 'potential concern'].includes(finding.label)
    )
      throw new Error('Invalid scored issue in manually reviewed demo report.');
    if (finding.importance === 0 || finding.category === 'financial relationships')
      continue;
    let penalty =
      (60 * (finding.language + finding.steering + finding.importance)) / 9;
    if (finding.label === 'potential concern') penalty *= 0.5;
    if (finding.prominent_repetition) penalty *= 1.25;
    if (finding.importance === 1) minor += penalty;
    else other += penalty;
  }
  return Math.floor(Math.max(0, 100 - Math.min(15, minor) - other) + 0.5);
}

function tableExists(db, table) {
  return Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
      .get(table),
  );
}

function migrationState(db) {
  const complete = tableExists(db, 'glsb_seed_complete');
  if (
    complete &&
    (db.prepare('SELECT completed FROM glsb_seed_complete').all().length !== 1 ||
      db.prepare('SELECT completed FROM glsb_seed_complete').get().completed !== 1)
  )
    throw new Error('Refusing to overwrite conflicting GLSB seed marker.');

  const migrations = tableExists(db, 'glsb_seed_migrations')
    ? db.prepare('SELECT version, content_hash FROM glsb_seed_migrations').all()
    : [];
  for (const migration of migrations)
    if (SEED_HASHES[migration.version] !== migration.content_hash)
      throw new Error('Refusing to overwrite an unknown GLSB seed migration.');
  if (migrations.some(({ version }) => version === 2) && !complete)
    throw new Error('Refusing to overwrite an incomplete GLSB seed migration.');
  return {
    complete,
    legacy:
      migrations.some(({ version }) => version === 1) ||
      (complete && !migrations.some(({ version }) => version === 2)),
  };
}

function exactReportRow(db, report, documentById) {
  const primary = report.payload.filings.find(({ role }) => role === 'primary');
  const prior = report.payload.filings.find(({ role }) => role === 'prior');
  const companyId = documentById.get(primary.id).companyId;
  const filingIds = JSON.stringify(report.payload.filings.map(({ id }) => id));
  const payload = JSON.stringify({
    ...report.payload,
    version: 2,
    preprocessing: { status: 'illustrative' },
    filings: report.payload.filings.map((filing) => {
      const document = documentById.get(filing.id);
      return {
        ...filing,
        source: {
          language: document.market === 'DE' ? 'de' : 'en',
          sha256: document.sourceHash,
        },
      };
    }),
  });
  const hash = sha256(payload);
  const expected = {
    id: report.id,
    company_id: companyId,
    primary_id: primary.id,
    prior_id: prior?.id || null,
    filing_ids: filingIds,
    created_at: report.createdAt,
  };
  const existing = db.prepare('SELECT * FROM report_runs WHERE id=?').get(report.id);
  if (!existing) {
    const columns = [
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
      'pipeline_version',
    ];
    db.prepare(
      `INSERT INTO report_runs (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
    ).run(
      report.id,
      companyId,
      primary.id,
      prior?.id || null,
      filingIds,
      'complete',
      'finished',
      '',
      report.createdAt,
      report.createdAt,
      payload,
      Buffer.byteLength(payload),
      2,
    );
    return;
  }
  if (Object.entries(expected).some(([column, value]) => existing[column] !== value))
    throw new Error('Refusing to overwrite conflicting report_runs seed data.');
  if (
    existing.status === 'unavailable' &&
    existing.stage === 'pruned' &&
    existing.payload === null &&
    existing.artifact_bytes === 0 &&
    existing.error === 'Saved report pruned by storage quota.'
  ) {
    if (existing.pipeline_version !== 2)
      db.prepare('UPDATE report_runs SET pipeline_version=2 WHERE id=?').run(report.id);
    return;
  }

  const existingHash =
    typeof existing.payload === 'string' ? sha256(existing.payload) : '';
  const allowedHashes = [legacyReports[report.id], reviewedReports[report.id], hash];
  if (
    existing.status !== 'complete' ||
    existing.stage !== 'finished' ||
    existing.error !== '' ||
    existing.completed_at !== report.createdAt ||
    !allowedHashes.includes(existingHash) ||
    existing.artifact_bytes !== Buffer.byteLength(existing.payload)
  )
    throw new Error('Refusing to overwrite conflicting report_runs seed data.');
  if (existingHash !== hash || existing.pipeline_version !== 2)
    db.prepare(
      `UPDATE report_runs SET status='complete', stage='finished', error='',
        completed_at=?, payload=?, artifact_bytes=?, pipeline_version=2 WHERE id=?`,
    ).run(report.createdAt, payload, Buffer.byteLength(payload), report.id);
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
    const state = migrationState(db);
    const reports = JSON.parse(readFileSync(join(__dirname, 'reports.json'), 'utf8'));
    const expectedReportIds = Object.keys(reviewedReports).sort();
    if (
      reports.length !== 6 ||
      JSON.stringify(reports.map(({ id }) => id).sort()) !==
        JSON.stringify(expectedReportIds) ||
      reports.some(
        (report) =>
          sha256(JSON.stringify(report.payload)) !== reviewedReports[report.id],
      )
    )
      throw new Error('Invalid versioned GLSB demo reports.');
    const result = {
      companies: [usCompanyId, deCompanyId],
      filings: filings.map((filing) =>
        sha256(`${filing.market}:local-fictional:${filing.code}`),
      ),
      reports: reports.map((report) => report.id),
    };

    const documents = filings.map((filing) => {
      const source = readFileSync(join(sourceDir, filing.file));
      const text = source.toString('utf8');
      const sections = text.trim().split(/\n\s*\n/);
      const legacySource = Buffer.from(`${sections.slice(0, -1).join('\n\n')}\n`);
      const legacyText = legacySource.toString('utf8');
      if (
        sha256(source) !== reviewedSources[filing.file] ||
        sections.length !== 9 ||
        sha256(legacySource) !== legacySources[filing.file] ||
        !text.startsWith(`${NAME} —`) ||
        !/Fiktive Quelldatei|Fictional source document/.test(text) ||
        /https?:\/\/|\bCIK\b|\bSEC\b|\bUnternehmensregister\b/i.test(text)
      )
        throw new Error(`Unsafe or incomplete fictional source: ${filing.file}`);
      const anchors = anchorsFor(text, filing);
      const legacyAnchors = anchorsFor(legacyText, filing);
      const anchorBytes = fileBytes(anchors);
      const legacyAnchorBytes = fileBytes(legacyAnchors);
      const sourceHash = sha256(source);
      const sourceKey = `${filing.market}:local-fictional:${filing.code}`;
      const id = sha256(sourceKey);
      ensureVersionedFile(
        join(library, `${id}.source`),
        source,
        legacySource,
      );
      ensureVersionedFile(
        join(library, `${id}.anchors.json`),
        anchorBytes,
        legacyAnchorBytes,
      );
      return {
        ...filing,
        id,
        sourceHash,
        sourceKey,
        url: `/documents/${id}?lang=${filing.market === 'DE' ? 'de' : 'en'}`,
        anchors,
        provenance: JSON.stringify({ fictional: true, local: true, documents: [], sha256: sourceHash, language: filing.market.toLowerCase() === 'de' ? 'de' : 'en' }),
        artifactBytes: source.length + anchorBytes.length,
        legacyArtifactBytes: legacySource.length + legacyAnchorBytes.length,
      };
    });
    const documentsById = new Map(documents.map((document) => [document.id, document]));
    if (
      new Set(
        reports.map(
          (report) =>
            report.payload.filings.find((filing) => filing.role === 'primary')?.id,
        ),
      ).size !== 6
    )
      throw new Error('Expected one static review for each demo source document.');

    for (const report of reports) {
      const payload = report.payload;
      const reviewedDocuments = payload.filings.map((filing) =>
        documentsById.get(filing.id),
      );
      const sections = reviewedDocuments.reduce(
        (count, document) => count + (document?.anchors.length || 0),
        0,
      );
      if (
        !/^[a-f0-9-]{36}$/.test(report.id) ||
        reviewedDocuments.some(
          (document) => !document || document.market !== report.market,
        ) ||
        payload.reviewMethod !== 'manual' ||
        payload.coverage?.complete !== true ||
        payload.coverage.reviewed !== sections ||
        payload.coverage.total !== sections ||
        payload.score !== calculatedScore(payload.findings) ||
        payload.scoreGate !== 'preliminary' ||
        !payload.limits?.en.includes(PROVENANCE) ||
        !payload.limits?.de.includes(PROVENANCE)
      )
        throw new Error(`Invalid manually reviewed demo report: ${report.id}`);
      for (const key of ['summary', 'changes', 'findings', 'risks'])
        for (const item of payload[key]) {
          const bilingual = key === 'findings'
            ? ['title', 'explanation', 'uncertainty']
            : ['text'];
          if (
            bilingual.some(
              (field) =>
                typeof item[field]?.en !== 'string' ||
                typeof item[field]?.de !== 'string',
            )
          )
            throw new Error(`Demo report ${report.id} is missing bilingual ${key} text.`);
          for (const citation of item.evidence || []) {
            const anchor = documentsById
              .get(citation.filingId)
              ?.anchors.find(({ id }) => id === citation.anchor);
            if (!anchor?.text.includes(citation.quote))
              throw new Error(`Demo report ${report.id} has invalid source evidence.`);
          }
        }
      if (payload.sentimentExamples) {
        const example = payload.sentimentExamples;
        if (
          example.provenance !== PROVENANCE ||
          example.sentiment_kind !== 'financial sentiment; not financial bias' ||
          example.model !== null ||
          example.model_revision !== null ||
          example.translation_model !== null ||
          example.translation_revision !== null ||
          !Array.isArray(example.passages) ||
          example.passages.length !== example.coverage?.passages ||
          example.coverage.complete_extraction !== false
        )
          throw new Error(`Invalid illustrative sentiment in demo report ${report.id}.`);
        for (const passage of example.passages) {
          const scores = passage.sentiment?.scores;
          if (
            !['positive', 'negative', 'neutral'].includes(passage.sentiment?.label) ||
            !scores ||
            Object.keys(scores).sort().join(',') !== 'negative,neutral,positive' ||
            Object.values(scores).some((value) => !Number.isFinite(value) || value < 0 || value > 1) ||
            Math.abs(Object.values(scores).reduce((sum, value) => sum + value, 0) - 1) > 0.000001 ||
            passage.sentiment.label !==
              Object.keys(scores).reduce((best, label) =>
                scores[label] > scores[best] ? label : best,
              )
          )
            throw new Error(`Invalid illustrative sentiment scores in demo report ${report.id}.`);
          for (const citation of passage.evidence || []) {
            const anchor = documentsById
              .get(citation.filingId)
              ?.anchors.find(({ id }) => id === citation.anchor);
            if (!anchor?.text.includes(citation.quote))
              throw new Error(`Demo report ${report.id} has invalid sentiment evidence.`);
          }
        }
      }
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      if (!db.prepare('PRAGMA table_info(report_runs)').all().some(({ name }) => name === 'pipeline_version'))
        db.exec('ALTER TABLE report_runs ADD COLUMN pipeline_version INTEGER NOT NULL DEFAULT 1');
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
        exactVersionedRow(db, filing, filing.legacyArtifactBytes);
      }
      for (const report of reports) exactReportRow(db, report, documentsById);

      db.exec(
        'CREATE TABLE IF NOT EXISTS glsb_seed_migrations (version INTEGER PRIMARY KEY, content_hash TEXT NOT NULL)',
      );
      if (state.legacy)
        db.prepare('INSERT OR IGNORE INTO glsb_seed_migrations VALUES (1, ?)')
          .run(SEED_HASHES[1]);
      db.prepare('INSERT OR IGNORE INTO glsb_seed_migrations VALUES (2, ?)')
        .run(SEED_HASHES[2]);
      if (!state.complete) {
        db.exec('CREATE TABLE glsb_seed_complete (completed INTEGER NOT NULL)');
        db.exec('INSERT INTO glsb_seed_complete VALUES (1)');
      }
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
