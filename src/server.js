'use strict';

const { readFileSync, mkdirSync, rmSync, createReadStream } = require('node:fs');
const { open } = require('node:fs/promises');
const { join, extname } = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const https = require('node:https');
const { openStore, startCollector, mountainDay } = require('./rss');
const { SearchError, searchUs, searchGermany, validateSearch } = require('./company-search');
const { secReference, companyId } = require('./company-store');
const { MAX_FILINGS, MAX_UPLOAD, MAX_STORAGE, openAnalysisStore } = require('./analysis-store');
const mountainTime = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Denver', timeZoneName: 'short' });
const mountainDateNumeric = new Intl.DateTimeFormat('en-US', { month: '2-digit', day: '2-digit', year: 'numeric', timeZone: 'America/Denver' });

const headers = {
  'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer'
};

function hosts(value) {
  const result = new Set((value ?? '').split(',').map((host) => host.trim().toLowerCase()).filter(Boolean));
  if (!result.size || [...result].some((host) => !/^[a-z0-9.-]+$/.test(host))) throw new Error('ALLOWED_HOSTS must be DNS hostnames');
  return result;
}

function reply(response, status, body = '', extraHeaders = {}) {
  clearTimeout(response.requestDeadline);
  response.writeHead(status, { ...headers, ...extraHeaders, 'content-length': Buffer.byteLength(body) });
  response.end(body);
}

function readJsonBody(request, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0, tooLarge = false;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) tooLarge = true;
      else if (!tooLarge) chunks.push(chunk);
    });
    request.on('end', () => {
      if (tooLarge) return reject(Object.assign(new Error('Request body is too large.'), { status: 413 }));
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('Invalid JSON request body.'), { status: 400 })); }
    });
    request.on('error', () => reject(Object.assign(new Error('Could not read request body.'), { status: 400 })));
  });
}

function safeStatus(job) {
  const { id, market, title, status, error, created_at, updated_at, completed_at } = job;
  return { id, market, title, status, error, createdAt: created_at, updatedAt: updated_at, completedAt: completed_at };
}

function readAnalysisResult(dataDir, id) {
  const raw = readFileSync(join(dataDir ?? '/analysis', 'documents', `${id}.result.json`));
  if (raw.length > 16 * 1024 * 1024) throw new Error('Analysis result exceeds the response limit.');
  return JSON.parse(raw.toString('utf8'));
}

async function verifyReportUpload(dataDir, upload) {
  const hash = createHash('sha256');
  let size = 0;
  try {
    for await (const chunk of createReadStream(join(dataDir ?? '/analysis', 'uploads', `${upload.id}.upload`))) {
      size += chunk.length;
      if (size > upload.size) throw new Error();
      hash.update(chunk);
    }
  } catch {
    throw Object.assign(new Error('Staged upload is missing or has changed.'), { status: 409 });
  }
  if (size !== upload.size || hash.digest('hex') !== upload.sha256) {
    throw Object.assign(new Error('Staged upload is missing or has changed.'), { status: 409 });
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

function renderFeed(items) {
  if (!items.length) return '<p class="feed-empty" data-de="Noch keine Meldungen verfügbar. Bitte versuchen Sie es später erneut.">No updates available yet. Please check back later.</p>';
  const filingNames = {
    '10-K': ['Annual report', 'Jahresbericht'],
    '10-Q': ['Quarterly report', 'Quartalsbericht'],
    '8-K': ['Current report', 'Aktuelle Meldung'],
    '20-F': ['Foreign issuer annual report', 'Jahresbericht ausländischer Emittenten'],
    '6-K': ['Foreign issuer report', 'Bericht ausländischer Emittenten'],
    'S-1': ['Registration statement', 'Registrierungserklärung'],
    '4': ['Insider ownership change', 'Änderung einer Insiderbeteiligung'],
    '13F-HR': ['Institutional investment manager holdings', 'Wertpapierbestände institutioneller Verwalter'],
    '424B1': ['Prospectus', 'Prospekt'],
    '424B2': ['Prospectus supplement', 'Prospektnachtrag'],
    '424B3': ['Prospectus', 'Prospekt'],
    '424B4': ['Prospectus', 'Prospekt'],
    '424B5': ['Prospectus supplement', 'Prospektnachtrag'],
    '424B7': ['Prospectus', 'Prospekt'],
    '487': ['Pre-effective pricing amendment', 'Preisänderung vor Inkrafttreten'],
  };
  const groups = [], companies = new Map();
  for (const item of items) {
    if (item.publisher !== 'SEC') { groups.push({ item }); continue; }
    const name = item.company_name || item.title;
    const reference = secReference(item);
    const key = reference ? reference.cik : item.link;
    let group = companies.get(key);
    if (!group) { group = { company: name, reference, filings: [] }; companies.set(key, group); groups.push(group); }
    group.filings.push(item);
  }
  const filingEntry = (item, title) => {
    const names = filingNames[item.form_type];
    const label = title ?? `${names?.[0] ?? 'SEC filing'}${item.form_type ? ` (Form ${item.form_type})` : ''}`;
    const translatedLabel = title == null
      ? `${names?.[1] ?? 'SEC-Bericht'}${item.form_type ? ` (Form ${item.form_type})` : ''}`
      : null;
    const fetchedAt = item.first_fetched_at ? mountainTime.format(new Date(item.first_fetched_at)) : '';
    const published = item.published_at
      ? `<time datetime="${escapeHtml(item.published_at)}">${mountainDateNumeric.format(new Date(item.published_at)).replaceAll('/', '-')} <span data-de="um">at</span> ${escapeHtml(mountainTime.format(new Date(item.published_at)))}</time>`
      : '<span data-de="Veröffentlichungszeit nicht verfügbar">Publication time unavailable</span>';
    const labelHtml = translatedLabel
      ? `<span data-de="${escapeHtml(translatedLabel)}">${escapeHtml(label)}</span>`
      : escapeHtml(label);
    const link = `<a href="${escapeHtml(item.link)}" target="_blank" rel="noopener noreferrer">${labelHtml}<span class="visually-hidden" data-de=" (neuer Tab)"> (opens in a new tab)</span></a>`;
    return `<div class="filing-entry" data-link="${escapeHtml(item.link)}"><p class="filing-title">${link}</p><p class="filing-meta"><span><span data-de="Veröffentlicht">Published</span>: ${published}</span>${fetchedAt ? `<span><span data-de="Hinzugefügt">Added</span>: <time datetime="${escapeHtml(item.first_fetched_at)}">${escapeHtml(fetchedAt)}</time></span>` : ''}</p></div>`;
  };
  return groups.map((group) => {
    if (group.item) {
      const item = group.item;
      if (item.publisher === 'BaFin')
        return `<article class="feed-item company-group" data-publisher="BaFin"><h3 class="company-heading">BaFin</h3>${filingEntry(item, item.title)}</article>`;
      const date = item.published_at ? `<time datetime="${escapeHtml(item.published_at)}">${escapeHtml(mountainDay(item.published_at))}</time>` : '';
      const heading = item.title;
      return `<article class="feed-item" data-publisher="${escapeHtml(item.publisher)}"><div class="meta"><span class="publisher">${escapeHtml(item.publisher)}</span>${date}</div><h3><a href="${escapeHtml(item.link)}" target="_blank" rel="noopener noreferrer">${escapeHtml(heading)}<span class="visually-hidden" data-de=" (neuer Tab)"> (opens in a new tab)</span></a></h3></article>`;
    }
    return `<article class="feed-item company-group" data-publisher="SEC" data-company="${escapeHtml(group.company.toLocaleLowerCase())}"><h3 class="company-heading">${group.reference ? `<a href="/companies/${companyId('US',group.reference.cik)}">${escapeHtml(group.company)}</a>` : escapeHtml(group.company)}</h3>${filingEntry(group.filings[0])}${group.filings.length > 1 ? `<details class="more-filings"><summary><span data-de="${group.filings.length - 1} weitere Berichte anzeigen">Show ${group.filings.length - 1} more filings</span></summary><div class="filing-list">${group.filings.slice(1).map(filingEntry).join('')}</div></details>` : ''}</article>`;
  }).join('');
}

function createServer(options) {
  const catalog = options.analysisStore?.catalog;
  if (catalog) options.store?.archive?.(items => catalog.saveFeed(items));
  const currentTime = () => (options.now?.() ?? new Date()).toISOString();
  const scripts = [...options.html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
  if (scripts.length !== 1) throw new Error('HTML must contain exactly one inline script');
  const scriptHash = createHash('sha256').update(scripts[0][1]).digest('base64');
  const magnifierPng = readFileSync(join(__dirname, '../public/zwicky-magnifier.png'));
  const attempts = new Map();
  let uploadingBytes = 0;
  const cleanupUploads = () => {
    options.analysisStore?.cleanupReportUploads((id) => {
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
        rmSync(join(options.analysisDataDir ?? '/analysis', 'uploads', `${id}.upload`), { force: true });
      }
    });
  };
  if (options.analysisDataDir) cleanupUploads();
  const server = https.createServer({ ...options.tls, maxHeaderSize: 8 * 1024, insecureHTTPParser: false }, async (request, response) => {
    request.once('close', () => clearTimeout(response.requestDeadline));
    const now = options.now?.().getTime() ?? Date.now();
    const client = request.socket.remoteAddress ?? 'unknown';
    const state = attempts.get(client);
    const recent = !state || now - state.startedAt >= 60_000
      ? { startedAt: now, count: 1 }
      : { startedAt: state.startedAt, count: state.count + 1 };
    attempts.set(client, recent);
    if (attempts.size > 1_000) {
      for (const [ip, item] of attempts) if (now - item.startedAt > 60_000) attempts.delete(ip);
      if (attempts.size > 1_000) attempts.delete(attempts.keys().next().value);
    }

    const host = request.headers.host?.toLowerCase().replace(/:\d+$/, '');
    if (recent.count > options.rateLimit) return reply(response, 429, 'Too many requests.\n');
    if (!options.allowedHosts.has(host)) return reply(response, 421, 'Misdirected request.\n');
    const url = new URL(request.url, 'https://localhost');
    if (request.method === 'GET' && url.pathname === '/zwicky-magnifier.png') {
      return reply(response, 200, magnifierPng, { 'content-type': 'image/png', 'cache-control': 'public, max-age=3600' });
    }
    const reportUpload = /^\/api\/report-runs\/([0-9a-f-]{36})\/upload$/i.exec(url.pathname);
    const oldAnalysisUpload = /^\/api\/analysis-jobs\/[0-9a-f-]{36}\/upload$/i.test(url.pathname);
    if (request.method === 'POST' && (url.pathname === '/api/analysis-jobs' || oldAnalysisUpload)) {
      return reply(response, 410, 'Standalone sentiment analysis has been retired. Start a report from a company page instead.\n');
    }
    if (request.method !== 'GET' && !(request.method === 'POST' && (url.pathname === '/api/report-runs' || reportUpload))) return reply(response, 405, 'Method not allowed.\n');
    if (reportUpload && request.method === 'POST') {
      if (request.headers.origin && request.headers.origin !== `https://${request.headers.host}` || request.headers['sec-fetch-site'] === 'cross-site') return reply(response, 403, 'Cross-origin request rejected.\n');
      const size = Number(request.headers['content-length']);
      if (request.headers['transfer-encoding'] || !Number.isSafeInteger(size) || size < 1 || size > MAX_UPLOAD) return reply(response, 413, 'Choose a document up to 25 MiB.\n');
      if (!options.analysisStore) return reply(response, 503, 'Analysis is not configured.\n');
      const failedRunId = reportUpload[1], filingId = url.searchParams.get('filingId');
      try { options.analysisStore.assertReportUploadAllowed(failedRunId, filingId); }
      catch (error) { return reply(response, error.status ?? 409, `${error.message}\n`); }
      const filename = url.searchParams.get('filename') ?? '', language = url.searchParams.get('language');
      const contentType = { '.pdf': 'application/pdf', '.html': 'text/html', '.htm': 'text/html', '.xml': 'application/xml', '.txt': 'text/plain' }[extname(filename).toLowerCase()];
      if (!filename || filename.length > 120 || /[\u0000-\u001f\u007f/\\]/.test(filename) || !contentType || !['en', 'de'].includes(language)) return reply(response, 400, 'Choose PDF, HTML, XML, or TXT and the document language.\n');
      try { cleanupUploads(); }
      catch { return reply(response, 503, 'Could not clean up expired uploads.\n'); }
      if (options.analysisStore.storageBytes() + uploadingBytes + size > MAX_STORAGE) return reply(response, 507, 'Analysis storage is full.\n');
      clearTimeout(response.requestDeadline);
      response.requestDeadline = setTimeout(() => request.destroy(), 120_000);
      response.requestDeadline.unref();
      uploadingBytes += size;
      const id = randomUUID(), directory = join(options.analysisDataDir ?? '/analysis', 'uploads'), path = join(directory, `${id}.upload`);
      let staged = false;
      try {
        mkdirSync(directory, { recursive: true });
        const file = await open(path, 'wx', 0o600), hash = createHash('sha256');
        let received = 0, signature = Buffer.alloc(0);
        try {
          for await (const chunk of request) {
            received += chunk.length;
            if (received > size) throw new Error('Upload exceeds its declared size.');
            if (signature.length < 5) signature = Buffer.concat([signature, chunk]).subarray(0, 5);
            hash.update(chunk);
            await file.writeFile(chunk);
          }
        } finally { await file.close(); }
        if (received !== size || contentType === 'application/pdf' && signature.toString('ascii') !== '%PDF-') throw new Error('The uploaded document is incomplete or is not a PDF.');
        const result = options.analysisStore.stageReportUpload(failedRunId, filingId, { id, filename, contentType, language, sha256: hash.digest('hex'), size });
        staged = true;
        return reply(response, 201, JSON.stringify(result), { 'content-type': 'application/json; charset=utf-8' });
      } catch (error) {
        return reply(response, error.status ?? (error.message === 'Analysis storage is full.' ? 507 : 400), error.code ? 'Could not store the uploaded document.\n' : `${error.message}\n`);
      } finally {
        uploadingBytes -= size;
        if (!staged) rmSync(path, { force: true });
      }
    }
    if (request.method === 'POST' && url.pathname === '/api/report-runs') {
      const bodySize = Number(request.headers['content-length'] ?? 0);
      if (request.headers['transfer-encoding'] || !Number.isSafeInteger(bodySize) || bodySize < 0 || bodySize > 16 * 1024) return reply(response, 413, 'Request body is too large or unsupported.\n');
      if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) return reply(response, 415, 'Expected a JSON request body.\n');
      if (request.headers.origin && request.headers.origin !== `https://${request.headers.host}` || request.headers['sec-fetch-site'] === 'cross-site') return reply(response, 403, 'Cross-origin request rejected.\n');
      if (!catalog) return reply(response, 503, JSON.stringify({ error: 'Company reports are not configured.' }), { 'content-type': 'application/json; charset=utf-8' });
      response.requestDeadline = setTimeout(() => request.destroy(), 5_000);
      response.requestDeadline.unref();
      try {
        const body = await readJsonBody(request);
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid report request.');
        const uploadIds = body.uploadIds ?? {};
        if (!uploadIds || typeof uploadIds !== 'object' || Array.isArray(uploadIds) || Object.keys(uploadIds).length > MAX_FILINGS) throw new Error('Invalid upload selection.');
        const selected = new Set([body.primaryId, body.priorId, ...(Array.isArray(body.additionalIds) ? body.additionalIds : [])]);
        for (const [filingId, uploadId] of Object.entries(uploadIds)) {
          if (!selected.has(filingId)) throw new Error('Upload is not attached to a selected filing.');
          const upload = options.analysisStore?.reportUpload(uploadId);
          if (!/^[a-f0-9]{64}$/.test(filingId) || !upload || upload.filing_id !== filingId || upload.run_id !== null ||
              (body.failedRunId && upload.failed_run_id !== body.failedRunId)) {
            throw Object.assign(new Error('Upload is invalid, already used, or does not belong to this filing.'), { status: 409 });
          }
          catalog.assertReportUploadAllowed(upload.failed_run_id, filingId);
          await verifyReportUpload(options.analysisDataDir, upload);
        }
        const report = catalog.enqueueReport(body);
        return reply(response, 202, JSON.stringify({ id: report.id, status: report.status }), { 'content-type': 'application/json; charset=utf-8' });
      } catch (error) {
        return reply(response, error.status ?? 400, JSON.stringify({ error: error.message || 'Invalid report request.' }), { 'content-type': 'application/json; charset=utf-8' });
      }
    }
    if (/^\/(?:companies\/|reports\/|documents\/|api\/companies\/|api\/company-filings\/|api\/report-runs|api\/reports\/|viewer-assets\/)/.test(url.pathname) && await require('./company-pages').handleCompanyRequest({request,response,url,options,catalog,reply})) return;
    if (url.pathname === '/api/analysis-jobs') {
      if (request.headers['transfer-encoding'] || (request.headers['content-length'] && request.headers['content-length'] !== '0')) return reply(response, 413, 'Request body not accepted.\n');
      if (!options.analysisStore) return reply(response, 503, JSON.stringify({ error: 'Analysis is not configured.' }), { 'content-type': 'application/json; charset=utf-8' });
      try {
        const ids = (url.searchParams.get('ids') ?? '').split(',');
        if (!ids.length || ids.length > MAX_FILINGS) throw new Error('Invalid job IDs.');
        return reply(response, 200, JSON.stringify({ jobs: options.analysisStore.getMany(ids).map(safeStatus) }), { 'content-type': 'application/json; charset=utf-8' });
      } catch (error) {
        return reply(response, 400, JSON.stringify({ error: error.message || 'Invalid job IDs.' }), { 'content-type': 'application/json; charset=utf-8' });
      }
    }
    const analysisJob = /^\/api\/analysis-jobs\/([0-9a-f-]{36})$/i.exec(url.pathname);
    if (analysisJob) {
      if (request.headers['transfer-encoding'] || (request.headers['content-length'] && request.headers['content-length'] !== '0')) return reply(response, 413, 'Request body not accepted.\n');
      if (!options.analysisStore) return reply(response, 503, JSON.stringify({ error: 'Analysis is not configured.' }), { 'content-type': 'application/json; charset=utf-8' });
      const job = options.analysisStore.get(analysisJob[1]);
      if (!job) return reply(response, 404, JSON.stringify({ error: 'Analysis job not found.' }), { 'content-type': 'application/json; charset=utf-8' });
      let result = null;
      if (job.status === 'complete') {
        try {
          result = readAnalysisResult(options.analysisDataDir, job.id);
        } catch { return reply(response, 500, JSON.stringify({ error: 'Stored analysis result is unavailable.' }), { 'content-type': 'application/json; charset=utf-8' }); }
      }
      return reply(response, 200, JSON.stringify({ job: safeStatus(job), result }), { 'content-type': 'application/json; charset=utf-8' });
    }
    const analysisPage = /^\/analysis\/([0-9a-f-]{36})$/i.exec(url.pathname);
    if (analysisPage) {
      if (request.headers['transfer-encoding'] || (request.headers['content-length'] && request.headers['content-length'] !== '0')) return reply(response, 413, 'Request body not accepted.\n');
      if (!options.analysisStore) return reply(response, 503, 'Analysis is not configured.\n');
      const job = options.analysisStore.get(analysisPage[1]);
      if (!job) return reply(response, 404, 'Analysis job not found.\n');
      const de = url.searchParams.get('lang') === 'de';
      const lang = de ? 'de' : 'en';
      let result;
      if (job.status === 'complete') {
        try {
          result = readAnalysisResult(options.analysisDataDir, job.id);
        } catch {}
      }
      const { page, stateText } = require('./company-pages');
      const labels = de ? { positive: 'Positiv', negative: 'Negativ', neutral: 'Neutral' }
        : { positive: 'Positive', negative: 'Negative', neutral: 'Neutral' };
      const title = de ? 'Textstimmung' : 'Passage sentiment';
      const passages = Array.isArray(result?.passages) ? result.passages : [];
      const body = `<h1>${title}</h1><p>${escapeHtml(job.title)}</p>${result
        ? `<p class="muted">${de ? 'Textstimmung ist kein Bias-Score.' : 'Sentiment is not a bias score.'}</p>
          ${passages.map((passage, index) => `<article><h2>${de ? 'Textstelle' : 'Passage'} ${index + 1}</h2>${typeof passage?.sentiment?.label === 'string' && Object.hasOwn(labels, passage.sentiment.label) ? `<p class="report-tag">${labels[passage.sentiment.label]}</p>` : ''}
          <blockquote${job.market === 'US' ? ' lang="en"' : ''}>${escapeHtml(passage?.original ?? '')}</blockquote>
          ${passage?.translation ? `<details><summary>${de ? 'Englische Übersetzung' : 'English translation'}</summary><p lang="en">${escapeHtml(passage.translation)}</p></details>` : ''}</article>`).join('') || `<p>${de ? 'Keine Textstellen gespeichert.' : 'No saved passages.'}</p>`}
          <p><a href="/api/analysis-jobs/${encodeURIComponent(job.id)}">${de ? 'Ergebnisdaten (JSON)' : 'Result data (JSON)'}</a></p>`
        : `<p>${job.status === 'complete' ? (de ? 'Ergebnis nicht verfügbar.' : 'Result unavailable.') : stateText(job.status, lang)}${job.error ? ` — ${escapeHtml(job.error)}` : ''}</p>`}`;
      const rendered = page(title, body, { lang });
      return reply(response, 200, rendered.html, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': rendered.csp });
    }
    if (url.pathname === '/api/filings') {
      if (request.headers['transfer-encoding'] || (request.headers['content-length'] && request.headers['content-length'] !== '0')) return reply(response, 413, 'Request body not accepted.\n');
      const source = url.searchParams.get('source') ?? '';
      const from = url.searchParams.get('from') ?? '', to = url.searchParams.get('to') ?? '';
      if (from || to) return reply(response, 400, 'Recent Filings shows the past 24 hours. Use a company page for history.\n');
      const secOffset = Number(url.searchParams.get('secOffset') ?? 0);
      const otherOffset = Number(url.searchParams.get('otherOffset') ?? 0);
      if (!['', 'SEC', 'BaFin', 'ECB'].includes(source) || !Number.isInteger(secOffset) || secOffset < 0 || secOffset > 1_000_000 || !Number.isInteger(otherOffset) || otherOffset < 0 || otherOffset > 1_000_000) return reply(response, 400, 'Invalid feed filters.\n');
      const page = options.store?.page?.({ limit: 20, secOffset, otherOffset, source, now: currentTime() }) ?? { items: [], nextCursor: { secOffset, otherOffset }, hasMore: false };
      const body = JSON.stringify({ html: renderFeed(page.items), ...page });
      return reply(response, 200, body, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    }
    if (url.pathname === '/api/company-filings') {
      if (request.headers['transfer-encoding'] || (request.headers['content-length'] && request.headers['content-length'] !== '0')) return reply(response, 413, 'Request body not accepted.\n');
      const market = url.searchParams.get('market') ?? '';
      const company = url.searchParams.get('company') ?? '';
      const formType = url.searchParams.get('formType') ?? 'any';
      const year = url.searchParams.get('year') ?? '';
      if (!['US', 'DE'].includes(market)) return reply(response, 400, 'Choose a supported filing market.\n');
      try {
        validateSearch(company, formType, year, market);
        const fetcher = options.fetcher ?? fetch;
        let result = market === 'US'
          ? { market, companies: await searchUs({ company: company.trim(), formType, year, fetcher }) }
          : { market, filings: await searchGermany(company.trim(), { formType, year, fetcher }) };
        if (catalog) {
          result = catalog.saveSearch(result);
          const local = catalog.lookup(market,company.trim());
          const analysesFor = (id) => id ? catalog.company(id)?.reports?.filter(({ status }) => status === 'complete').map(({ id: reportId, status, created_at }) => ({ id: reportId, status, createdAt: created_at })) ?? [] : [];
          const currentAnalysisFilingFor = (id) => {
            if (!id) return null;
            const report = catalog.latestReport(id);
            const filing = report?.primary_id ? catalog.filing(report.primary_id) : null;
            return filing ? { filingId: filing.id, title: filing.title, formType: filing.form_type, date: filing.report_date || filing.filed_at, filedAt: filing.filed_at } : null;
          };
          if (market === 'US') {
            const ids=new Set(result.companies.map(c=>c.companyId));
            result.companies.push(...local.filter(c=>!ids.has(c.id)).map(c=>{
              const currentAnalysisFiling=currentAnalysisFilingFor(c.id);
              return {name:c.name,ticker:c.ticker,cik:c.identity,companyId:c.id,filings:currentAnalysisFiling ? [currentAnalysisFiling] : [],currentAnalysisFiling};
            }));
            result.companies=result.companies.slice(0,5);
          } else {
            const ids=new Set(result.filings.map(f=>f.companyId));
            for(const c of local.filter(c=>!ids.has(c.id)))result.filings.push(...catalog.company(c.id).filings.slice(0,1).map(f=>({company:c.name,companyId:c.id,filingId:f.id,title:f.title,date:f.filed_at,url:f.url,information:f.form_type})));
          }
          if (market === 'US') {
            result.companies = result.companies.map(company => ({ ...company, analyses: analysesFor(company.companyId), currentAnalysisFiling: company.currentAnalysisFiling || currentAnalysisFilingFor(company.companyId) }));
          } else {
            result.filings = result.filings.map(filing => ({ ...filing, analyses: analysesFor(filing.companyId) }));
          }
        }
        return reply(response, 200, JSON.stringify(result), { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      } catch (error) {
        if (catalog && (!(error instanceof SearchError) || error.status !== 400)) {
          const cached = catalog.lookup(market, company.trim());
          if (cached.length) {
            const analysesFor = (id) => catalog.company(id)?.reports?.filter(({ status }) => status === 'complete').map(({ id: reportId, status, created_at }) => ({ id: reportId, status, createdAt: created_at })) ?? [];
            const currentAnalysisFilingFor = (id) => {
              const report = catalog.latestReport(id);
              const filing = report?.primary_id ? catalog.filing(report.primary_id) : null;
              return filing ? { filingId: filing.id, title: filing.title, formType: filing.form_type, date: filing.report_date || filing.filed_at, filedAt: filing.filed_at } : null;
            };
            const result = market === 'US' ? {market, companies:cached.map(c => { const currentAnalysisFiling = currentAnalysisFilingFor(c.id); return {name:c.name,ticker:c.ticker,cik:c.identity,companyId:c.id,filings:currentAnalysisFiling ? [currentAnalysisFiling] : [],currentAnalysisFiling,analyses:analysesFor(c.id)}; })} : {market,filings:cached.flatMap(c => catalog.company(c.id).filings.map(f => ({company:c.name,companyId:c.id,filingId:f.id,title:f.title,date:f.filed_at,url:f.url,information:f.form_type,analyses:analysesFor(c.id)})))};
            return reply(response,200,JSON.stringify({...result,cachedOnly:true}),{'content-type':'application/json; charset=utf-8'});
          }
        }
        const status = error instanceof SearchError ? error.status : 502;
        const message = error instanceof SearchError ? error.message : 'The filing source could not be searched. Please try again.';
        return reply(response, status, JSON.stringify({ error: message }), { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      }
    }
    if (!['/', '/index.html'].includes(url.pathname) || url.search) return reply(response, 404, 'Not found.\n');
    if (request.headers['transfer-encoding'] || (request.headers['content-length'] && request.headers['content-length'] !== '0')) {
      return reply(response, 413, 'Request body not accepted.\n');
    }
    request.on('data', () => request.destroy());
    const firstPage = options.store?.page?.({ limit: 20, secOffset: 0, otherOffset: 0, now: currentTime() }) ?? { items: (options.store?.recent?.({ now: currentTime() }) ?? []), nextCursor: { secOffset: 0, otherOffset: 20 }, hasMore: false };
    const pageButtons = Array.from({ length: Math.min(firstPage.totalPages ?? 1, 10) }, (_, index) => `<button type="button" class="page-number" data-page="${index}"${index === 0 ? ' aria-current="page"' : ''}>${index + 1}</button>`).join('');
    const initialCounts = firstPage.totalCounts ?? { sec: 0, other: 0 };
    const html = options.html.replace('<!-- FEED_ITEMS -->', () => `${renderFeed(firstPage.items)}<p class="feed-status" aria-live="polite"></p><nav class="feed-pagination" aria-label="Filing pages" data-de-aria-label="Berichtsseiten" data-total-pages="${firstPage.totalPages ?? 1}" data-sec-count="${initialCounts.sec}" data-other-count="${initialCounts.other}"${firstPage.hasMore ? '' : ' hidden'}><button id="previous-page" type="button" aria-label="Previous page" data-de-aria-label="Vorherige Seite" disabled>‹</button><div class="page-numbers">${pageButtons}</div><span class="page-ellipsis" hidden>…</span><button id="next-page" type="button" aria-label="Next page" data-de-aria-label="Nächste Seite"><span data-de="Weiter">Next</span> ›</button></nav>`);
    reply(response, 200, html, {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; img-src https:; script-src 'sha256-${scriptHash}'; connect-src 'self'; frame-src 'none'; form-action 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`
    });
  });

  Object.assign(server, { headersTimeout: 5_000, requestTimeout: 120_000, keepAliveTimeout: 2_000, maxRequestsPerSocket: 50, maxHeadersCount: 32 });
  server.on('clientError', (_error, socket) => socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'));
  return server;
}

if (require.main === module) {
  const port = Number(process.env.PORT ?? 8443);
  const allowedHosts = hosts(process.env.ALLOWED_HOSTS);
  const rateLimit = Number(process.env.RATE_LIMIT ?? 12000);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !Number.isInteger(rateLimit) || rateLimit < 1) throw new Error('PORT and RATE_LIMIT must be positive integers');
  const key = process.env.TLS_KEY_PATH, cert = process.env.TLS_CERT_PATH;
  if (!key || !cert) throw new Error('TLS_KEY_PATH and TLS_CERT_PATH are required');
  const store = openStore(process.env.RSS_DB_PATH ?? '/data/rss.sqlite');
  const analysisDataDir = process.env.ANALYSIS_DATA_DIR ?? '/analysis';
  mkdirSync(analysisDataDir, { recursive: true });
  require('../demo/seed').seed({ dataDir: analysisDataDir });
  const analysisStore = openAnalysisStore(join(analysisDataDir, 'analysis.sqlite'));
  const server = createServer({ tls: { key: readFileSync(key), cert: readFileSync(cert), minVersion: 'TLSv1.2' }, allowedHosts, rateLimit, html: readFileSync(`${__dirname}/../public/index.html`, 'utf8'), store, analysisStore, analysisDataDir });
  server.listen(port, '0.0.0.0', () => console.log(`Listening on https://0.0.0.0:${port}`));
  startCollector(store);
}

module.exports = { createServer, hosts, renderFeed };
