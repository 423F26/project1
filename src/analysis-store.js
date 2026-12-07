'use strict';

const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { companyStore, REPORT_UPLOAD_TTL_MS } = require('./company-store');

const ACCESSION = /^\d{10}-\d{2}-\d{6}$/;
const CIK = /^\d{10}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_FILINGS = 40;
const MAX_TITLE = 500;
const MAX_UPLOAD = 25 * 1024 * 1024;
const MAX_STORAGE = 25 * 1024 ** 3;

function checkedUrl(value, market, cik = '', accession = '') {
  if (typeof value !== 'string' || value.length > 4096) throw new Error('Invalid filing URL.');
  let url;
  try { url = new URL(value); } catch { throw new Error('Invalid filing URL.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('Invalid filing URL.');
  if (market === 'US') {
    const directory = accession.replaceAll('-', '');
    const prefix = `/Archives/edgar/data/${Number(cik)}/${directory}/`;
    if (url.origin !== 'https://www.sec.gov' || url.search || !ACCESSION.test(accession) || !CIK.test(cik) || !url.pathname.startsWith(prefix) || url.pathname.slice(prefix.length).includes('..') || !/^[A-Za-z0-9._-]+$/.test(url.pathname.slice(prefix.length))) throw new Error('Invalid SEC filing reference.');
  } else if (market === 'DE') {
    if (url.origin !== 'https://www.unternehmensregister.de' || !/^\/de\/(?:publication|deposits|registerPortalAdvice)(?:\/|$)/.test(url.pathname)) throw new Error('Invalid German register reference.');
  } else throw new Error('Unsupported filing market.');
  return url.href;
}

function normalizeFilings(input) {
  if (!Array.isArray(input) || input.length < 1 || input.length > MAX_FILINGS) throw new Error(`Choose between 1 and ${MAX_FILINGS} filings.`);
  const normalized = input.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid filing reference.');
    const market = item.market;
    const cik = market === 'US' && typeof item.cik === 'string' ? item.cik : '';
    const accession = market === 'US' && typeof item.accession === 'string' ? item.accession : '';
    const url = checkedUrl(item.url, market, cik, accession);
    const title = typeof item.title === 'string' && item.title.trim() && item.title.length <= MAX_TITLE && !/[\u0000-\u001f\u007f]/.test(item.title)
      ? item.title.trim() : 'Selected filing';
    const formType = typeof item.formType === 'string' && /^[A-Za-z0-9-]{0,12}$/.test(item.formType) ? item.formType : '';
    const sourceKey = market === 'US' ? `US:${cik}:${accession}` : `DE:${url}`;
    return { id: randomUUID(), sourceKey, market, url, cik, accession, title, formType };
  });
  return [...new Map(normalized.map((item) => [item.sourceKey, item])).values()];
}

function openAnalysisStore(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;');
  db.exec(readFileSync(join(__dirname, 'analysis-schema.sql'), 'utf8'));
  if (!db.prepare('PRAGMA table_info(company_filings)').all().some(c => c.name === 'source_description')) db.exec("ALTER TABLE company_filings ADD COLUMN source_description TEXT NOT NULL DEFAULT ''");
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!db.prepare('PRAGMA table_info(report_runs)').all().some((column) => column.name === 'pipeline_version')) {
      db.exec('ALTER TABLE report_runs ADD COLUMN pipeline_version INTEGER NOT NULL DEFAULT 1');
    }
    if (!db.prepare('PRAGMA table_info(report_runs)').all().some((column) => column.name === 'upload_ids')) {
      db.exec("ALTER TABLE report_runs ADD COLUMN upload_ids TEXT NOT NULL DEFAULT '{}'");
    }
    if (db.prepare('PRAGMA user_version').get().user_version < 2) {
      const now = new Date().toISOString();
      db.prepare(`UPDATE report_runs SET status='unavailable',stage='superseded',error='Legacy report run cancelled during pipeline migration.',payload=NULL,artifact_bytes=0,completed_at=?
        WHERE pipeline_version=1 AND status IN ('queued','running')`).run(now);
      db.prepare(`UPDATE analysis_jobs SET status='unavailable',error='Standalone analysis was retired during pipeline migration.',updated_at=?,completed_at=?
        WHERE status IN ('queued','fetching','extracting','translating','classifying')`).run(now, now);
      db.exec('DELETE FROM company_assessments; PRAGMA user_version=2');
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    db.close();
    throw error;
  }
  const catalog = companyStore(db, normalizeFilings);
  catalog.backfill();
  return {
    catalog,
    get(id) {
      if (!UUID.test(id)) return undefined;
      return db.prepare(`SELECT id, market, title, filing_url, status, error, result_path, created_at, updated_at, completed_at
        FROM analysis_jobs WHERE id=?`).get(id);
    },
    storageBytes() {
      return db.prepare('SELECT (SELECT COALESCE(SUM(artifact_bytes),0) FROM analysis_jobs)+(SELECT COALESCE(SUM(artifact_bytes),0) FROM library_documents)+(SELECT COALESCE(SUM(artifact_bytes),0) FROM report_runs)+(SELECT COALESCE(SUM(length(CAST(payload AS BLOB))),0) FROM company_assessments)+(SELECT COALESCE(SUM(size),0) FROM report_uploads) AS bytes').get().bytes;
    },
    assertReportUploadAllowed(failedRunId, filingId) {
      return catalog.assertReportUploadAllowed(failedRunId, filingId);
    },
    stageReportUpload(failedRunId, filingId, { id, filename, contentType, language, sha256, size }) {
      if (!UUID.test(id) || typeof filename !== 'string' || !filename || filename.length > 120 || /[\u0000-\u001f\u007f/\\]/.test(filename) ||
          !['application/pdf', 'text/html', 'application/xml', 'text/plain'].includes(contentType) || !['en', 'de'].includes(language) ||
          !/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(size) || size < 1 || size > MAX_UPLOAD) throw new Error('Invalid document upload.');
      db.exec('BEGIN IMMEDIATE');
      try {
        catalog.assertReportUploadAllowed(failedRunId, filingId);
        if (this.storageBytes() + size > MAX_STORAGE) throw Object.assign(new Error('Analysis storage is full.'), { status: 507 });
        db.prepare(`INSERT INTO report_uploads(id,failed_run_id,filing_id,filename,content_type,language,sha256,size,created_at)
          VALUES(?,?,?,?,?,?,?,?,?)`).run(id, failedRunId, filingId, filename, contentType, language, sha256, size, new Date().toISOString());
        db.exec('COMMIT');
        return { uploadId: id };
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    reportUpload(id) {
      return UUID.test(id) ? db.prepare('SELECT * FROM report_uploads WHERE id=?').get(id) || null : null;
    },
    cleanupReportUploads(removeFile = () => {}) {
      const cutoff = new Date(Date.now() - REPORT_UPLOAD_TTL_MS).toISOString();
      db.exec('BEGIN IMMEDIATE');
      try {
        const expired = db.prepare(`SELECT u.id FROM report_uploads u LEFT JOIN report_runs r ON r.id=u.run_id
          WHERE (u.run_id IS NULL AND u.created_at<?) OR (u.run_id IS NOT NULL AND (r.id IS NULL OR r.status NOT IN ('queued','running')))`).all(cutoff).map((row) => row.id);
        const removeRow = db.prepare('DELETE FROM report_uploads WHERE id=?');
        for (const id of expired) {
          removeFile(id);
          removeRow.run(id);
        }
        db.exec('COMMIT');
        return expired;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    getMany(ids) {
      if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_FILINGS || ids.some((id) => !UUID.test(id))) throw new Error('Invalid job IDs.');
      const unique = [...new Set(ids)];
      const placeholders = unique.map(() => '?').join(',');
      return db.prepare(`SELECT id, market, title, status, error, created_at, updated_at, completed_at
        FROM analysis_jobs WHERE id IN (${placeholders})`).all(...unique);
    },
    close: () => db.close()
  };
}

module.exports = { MAX_FILINGS, MAX_UPLOAD, MAX_STORAGE, checkedUrl, normalizeFilings, openAnalysisStore };
