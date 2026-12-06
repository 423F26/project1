'use strict';

const { DatabaseSync } = require('node:sqlite');
const { XMLParser, XMLValidator } = require('fast-xml-parser');

const mountainDate = new Intl.DateTimeFormat('en-CA', { timeZone:'America/Denver',year:'numeric',month:'2-digit',day:'2-digit' });
const mountainDay = (value) => {
  const d = new Date(value);
  return value && Number.isFinite(d.getTime()) ? mountainDate.format(d) : '';
};

const feedCompanyKey = (name, title, link) => {
  const match = /^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/(\d{1,10})\//.exec(link || '');
  return match ? match[1].padStart(10,'0') : (name || title).trim().toLowerCase();
};

const HOUR = 60 * 60 * 1000;
const sources = [
  ['ECB', 'https://www.ecb.europa.eu/rss/press.html'],
  ['ECB', 'https://www.ecb.europa.eu/rss/statpress.html'],
  ['ECB', 'https://www.ecb.europa.eu/rss/procurements.html'],
  ['BaFin', 'https://www.bafin.de/EN/service/rss/_function/RSS_Aufsicht.xml?nn=187494'],
  ['BaFin', 'https://www.bafin.de/EN/service/rss/_function/RSS_Presse.xml?nn=187494'],
  ['SEC', 'https://www.sec.gov/Archives/edgar/usgaap.rss.xml'],
  ['SEC', 'https://www.sec.gov/Archives/edgar/xbrlrss.all.xml'],
  ['SEC', 'https://www.sec.gov/Archives/edgar/xbrl-rr.rss.xml']
];
const parser = new XMLParser({ ignoreAttributes: false, htmlEntities: true });

function value(field) {
  if (typeof field === 'string' || typeof field === 'number') return String(field);
  if (field && typeof field === 'object') return value(field['#text']);
  return '';
}

function clean(field) {
  return value(field).replace(/<[^>]*>/g, ' ').replace(/&(?:amp|lt|gt|quot|apos|nbsp);|&#(?:x[0-9a-f]+|\d+);/gi, (entity) => {
    const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
    if (entity[1] !== '#') return named[entity.slice(1, -1).toLowerCase()];
    const point = entity[2]?.toLowerCase() === 'x' ? Number.parseInt(entity.slice(3, -1), 16) : Number.parseInt(entity.slice(2, -1), 10);
    return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : '';
  }).replace(/\s+/g, ' ').trim();
}

function field(item, names) {
  for (const name of names) {
    const result = clean(item[name]);
    if (result) return result;
  }
  return '';
}

function formType(item, excerpt) {
  const explicit = field(item, ['edgar:formType', 'formType', 'edgar:form', 'form']);
  if (explicit) return explicit;
  const code = /^([A-Z0-9-]{1,12})$/.exec(excerpt)?.[1];
  return code ?? '';
}

function itemLink(field) {
  const raw = typeof field === 'object' && field !== null ? field['@_href'] : value(field);
  try {
    const url = new URL(raw);
    if (url.protocol === 'http:' && ['www.sec.gov', 'www.ecb.europa.eu', 'www.bafin.de'].includes(url.hostname)) url.protocol = 'https:';
    return url.protocol === 'https:' ? url.href : null;
  } catch { return null; }
}

function parseFeed(xml, sourceUrl, publisher, fetchedAt) {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml) || XMLValidator.validate(xml) !== true) throw new Error('Invalid feed XML');
  const data = parser.parse(xml);
  const entries = data.rss?.channel?.item ?? data.feed?.entry ?? [];
  if (!data.rss && !data.feed) throw new Error('Not an RSS or Atom document');
  return (Array.isArray(entries) ? entries : [entries]).flatMap((item) => {
    const link = itemLink(item.link);
    const rawTitle = clean(item.title);
    const companyName = field(item, ['edgar:companyName', 'companyName', 'company']);
    const title = publisher === 'SEC'
      ? (companyName || rawTitle.replace(/\s+\(\d{6,}\)\s+\(Filer\)$/i, ''))
      : rawTitle;
    if (!link || !title) return [];
    const rawDate = value(item.pubDate ?? item['dc:date'] ?? item.published ?? item.updated);
    const date = Date.parse(rawDate);
    const excerpt = clean(item.description ?? item.summary ?? item['content:encoded']).slice(0, 500);
    return [{
      sourceUrl, publisher, itemId: value(item.guid ?? item.id) || link,
      title, link, publishedAt: Number.isFinite(date) ? new Date(date).toISOString() : null,
      excerpt, companyName: publisher === 'SEC' ? title : '',
      formType: publisher === 'SEC' ? formType(item, excerpt) : '', fetchedAt
    }];
  });
}

function openStore(path) {
  const db = new DatabaseSync(path);
  db.function('mountain_day', mountainDay);
  db.function('company_key', feedCompanyKey);
  let archive = null;
  db.exec(`CREATE TABLE IF NOT EXISTS feed_items (
    source_url TEXT NOT NULL,
    publisher TEXT NOT NULL,
    item_id TEXT NOT NULL,
    title TEXT NOT NULL,
    link TEXT NOT NULL,
    published_at TEXT,
    excerpt TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    company_name TEXT NOT NULL DEFAULT '',
    form_type TEXT NOT NULL DEFAULT '',
    first_fetched_at TEXT,
    PRIMARY KEY (source_url, item_id, link)
  )`);
  const tableInfo = db.prepare('PRAGMA table_info(feed_items)').all();
  const columns = new Set(tableInfo.map((column) => column.name));
  if (!columns.has('company_name')) db.exec("ALTER TABLE feed_items ADD COLUMN company_name TEXT NOT NULL DEFAULT ''");
  if (!columns.has('form_type')) db.exec("ALTER TABLE feed_items ADD COLUMN form_type TEXT NOT NULL DEFAULT ''");
  if (!columns.has('first_fetched_at')) db.exec('ALTER TABLE feed_items ADD COLUMN first_fetched_at TEXT');
  if (tableInfo.filter((column) => column.pk).sort((a, b) => a.pk - b.pk).map((column) => column.name).join(',') !== 'source_url,item_id,link') {
    db.exec('BEGIN');
    try {
      db.exec(`CREATE TABLE feed_items_v2 (
        source_url TEXT NOT NULL,
        publisher TEXT NOT NULL,
        item_id TEXT NOT NULL,
        title TEXT NOT NULL,
        link TEXT NOT NULL,
        published_at TEXT,
        excerpt TEXT NOT NULL,
        fetched_at TEXT NOT NULL,
        company_name TEXT NOT NULL DEFAULT '',
        form_type TEXT NOT NULL DEFAULT '',
        first_fetched_at TEXT,
        PRIMARY KEY (source_url, item_id, link)
      )`);
      db.exec(`INSERT INTO feed_items_v2
        (source_url, publisher, item_id, title, link, published_at, excerpt, fetched_at, company_name, form_type, first_fetched_at)
        SELECT source_url, publisher, item_id, title, link, published_at, excerpt, fetched_at, company_name, form_type, first_fetched_at FROM feed_items`);
      db.exec('DROP TABLE feed_items');
      db.exec('ALTER TABLE feed_items_v2 RENAME TO feed_items');
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  db.exec('CREATE INDEX IF NOT EXISTS feed_items_recent ON feed_items(COALESCE(published_at, fetched_at) DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS feed_items_link ON feed_items(link)');
  const firstSeen = db.prepare('SELECT COUNT(*) AS count, MIN(first_fetched_at) AS first_fetched_at FROM feed_items WHERE link = ?');
  const insert = db.prepare(`INSERT INTO feed_items
    (source_url, publisher, item_id, title, link, published_at, excerpt, fetched_at, company_name, form_type, first_fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (source_url, item_id, link) DO UPDATE SET
      publisher = excluded.publisher, title = excluded.title, link = excluded.link,
      published_at = excluded.published_at, excerpt = excluded.excerpt, fetched_at = excluded.fetched_at,
      company_name = excluded.company_name, form_type = excluded.form_type`);
  const recent = db.prepare(`SELECT publisher, title, link, published_at, excerpt, company_name, form_type, first_fetched_at FROM (
    SELECT publisher, title, link, published_at, excerpt, company_name, form_type, first_fetched_at,
      first_fetched_at AS sort_date,
      ROW_NUMBER() OVER (PARTITION BY link ORDER BY first_fetched_at DESC) AS rank
    FROM feed_items WHERE (? = '' OR publisher = ?)
      AND first_fetched_at >= ? AND first_fetched_at <= ?
    ) WHERE rank = 1 ORDER BY sort_date DESC, link ASC LIMIT ? OFFSET ?`);
  const filterSql = `(? = '' OR publisher = ?)
      AND first_fetched_at >= ? AND first_fetched_at <= ?`;
  const rankedSql = `WITH ranked AS (
    SELECT publisher, title, link, published_at, excerpt, company_name, form_type, first_fetched_at,
      first_fetched_at AS sort_date,
      ROW_NUMBER() OVER (PARTITION BY link ORDER BY first_fetched_at DESC) AS rank
    FROM feed_items WHERE ${filterSql}
  )`;
  const secGroups = db.prepare(`${rankedSql}
    SELECT company_key(company_name,title,link) AS company_key,
      MAX(COALESCE(NULLIF(company_name, ''), title)) AS company_name, MAX(sort_date) AS sort_date
    FROM ranked WHERE rank = 1 AND publisher = 'SEC'
    GROUP BY company_key ORDER BY sort_date DESC, company_key ASC LIMIT ? OFFSET ?`);
  const otherItems = db.prepare(`${rankedSql}
    SELECT publisher, title, link, published_at, excerpt, company_name, form_type, first_fetched_at, sort_date
    FROM ranked WHERE rank = 1 AND publisher <> 'SEC'
    ORDER BY sort_date DESC, link ASC LIMIT ? OFFSET ?`);
  const secCount = db.prepare(`${rankedSql}
    SELECT COUNT(*) AS count FROM (
      SELECT company_key(company_name,title,link) AS company_key
      FROM ranked WHERE rank = 1 AND publisher = 'SEC' GROUP BY company_key
    )`);
  const otherCount = db.prepare(`${rankedSql}
    SELECT COUNT(*) AS count FROM ranked WHERE rank = 1 AND publisher <> 'SEC'`);
  const companyFilings = (companyKeys, filters) => {
    if (!companyKeys.length) return [];
    const placeholders = companyKeys.map(() => '?').join(',');
    return db.prepare(`${rankedSql}
      SELECT publisher, title, link, published_at, excerpt, company_name, form_type, first_fetched_at, sort_date
      FROM ranked WHERE rank = 1 AND publisher = 'SEC'
        AND company_key(company_name,title,link) IN (${placeholders})
      ORDER BY sort_date DESC, link ASC`).all(...filters, ...companyKeys);
  };
  const filterArgs = (source, earliest, now) => [source, source, earliest, now];
  return {
    archive(callback) {
      archive = callback;
      for (const row of db.prepare("SELECT * FROM feed_items WHERE publisher='SEC'").iterate()) callback([row]);
    },
    save(items) {
      db.exec('BEGIN');
      try {
        for (const item of items) {
          const existing = firstSeen.get(item.link);
          const firstFetchedAt = existing.count ? existing.first_fetched_at : new Date(item.fetchedAt).toISOString();
          insert.run(item.sourceUrl, item.publisher, item.itemId, item.title, item.link, item.publishedAt, item.excerpt, item.fetchedAt, item.companyName ?? '', item.formType ?? '', firstFetchedAt);
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      if (archive) archive(items.map(i => ({...i,company_name:i.companyName,form_type:i.formType,published_at:i.publishedAt})));
    },
    recent({ limit = 20, offset = 0, source = '', now = new Date().toISOString() } = {}) {
      const earliest = new Date(Date.parse(now) - HOUR * 24).toISOString();
      return recent.all(source, source, earliest, now, limit, offset);
    },
    page({ limit = 20, secOffset = 0, otherOffset = 0, source = '', from = '', to = '', now = new Date().toISOString() } = {}) {
      const filters = filterArgs(source, new Date(Date.parse(now) - HOUR * 24).toISOString(), now);
      const selectedCompanies = source === 'BaFin' || source === 'ECB' ? [] : secGroups.all(...filters, 8, secOffset);
      const otherLimit = source === 'SEC' ? 0 : Math.max(0, limit - selectedCompanies.length);
      const otherRows = otherLimit ? otherItems.all(...filters, otherLimit, otherOffset) : [];
      const filings = companyFilings(selectedCompanies.map((group) => group.company_key), filters);
      const displayNames = new Map(selectedCompanies.map((group) => [group.company_key, group.company_name]));
      for (const item of filings) item.company_name = displayNames.get(feedCompanyKey(item.company_name,item.title,item.link)) || item.company_name;
      const items = [...filings, ...otherRows].sort((a, b) => String(b.sort_date).localeCompare(String(a.sort_date)) || a.link.localeCompare(b.link));
      const nextCursor = { secOffset: secOffset + selectedCompanies.length, otherOffset: otherOffset + otherRows.length };
      const secTotalCount = source === 'BaFin' || source === 'ECB' ? 0 : secCount.get(...filters).count;
      const otherTotalCount = source === 'SEC' ? 0 : otherCount.get(...filters).count;
      let remainingSec = secTotalCount, remainingOther = otherTotalCount, totalPages = 0;
      while (remainingSec > 0 || remainingOther > 0) {
        const secOnPage = Math.min(8, remainingSec);
        const otherOnPage = Math.min(Math.max(0, limit - secOnPage), remainingOther);
        remainingSec -= secOnPage;
        remainingOther -= otherOnPage;
        totalPages += 1;
      }
      return { items, nextCursor, hasMore: nextCursor.secOffset < secTotalCount || nextCursor.otherOffset < otherTotalCount, totalPages, totalCounts: { sec: secTotalCount, other: otherTotalCount } };
    },
    close: () => db.close()
  };
}

async function fetchXml(url, userAgent, fetcher = fetch) {
  const host = new URL(url).host;
  const signal = AbortSignal.timeout(10_000);
  let target = url;
  let response;
  for (let redirects = 0; redirects < 3; redirects++) {
    response = await fetcher(target, { headers: { 'user-agent': userAgent, accept: 'application/rss+xml, application/atom+xml, text/xml, application/xml' }, signal, redirect: 'manual' });
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const location = response.headers.get('location');
    if (!location) throw new Error('Feed redirect has no location');
    const next = new URL(location, target);
    if (next.protocol !== 'https:' || next.host !== host) throw new Error('Feed redirected outside its publisher host');
    target = next.href;
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      size += chunk.byteLength;
      if (size > 2 * 1024 * 1024) throw new Error('Feed exceeds 2 MiB');
      chunks.push(chunk);
    }
  } finally { reader.cancel().catch(() => {}); }
  const bytes = Buffer.concat(chunks);
  const declaration = bytes.subarray(0, 256).toString('ascii').match(/<\?xml\b[^>]*encoding\s*=\s*["']([^"']+)["']/i);
  return new TextDecoder(declaration?.[1] ?? 'utf-8', { fatal: true }).decode(bytes);
}

function startCollector(store, { fetcher = fetch, now = () => new Date(), schedule = setInterval, logger = console } = {}) {
  let running = false;
  async function refresh() {
    if (running) return;
    running = true;
    try {
      for (const [publisher, url] of sources) {
        try {
          const userAgent = publisher === 'SEC'
            ? 'FinancialBiasDetector/0.2.3 (charles.smith26@student.montana.edu)'
            : 'FinancialBiasDetector/0.2.3';
          const xml = await fetchXml(url, userAgent, fetcher);
          const items = parseFeed(xml, url, publisher, now().toISOString());
          store.save(items);
          logger.info?.(`RSS refreshed ${url}: ${items.length} items`);
        } catch (error) { logger.error(`RSS refresh failed for ${url}: ${error.message}`); }
      }
    } finally { running = false; }
  }
  const ready = refresh();
  const timer = schedule(refresh, HOUR);
  return { ready, refresh, stop: () => clearInterval(timer) };
}

module.exports = { mountainDay, HOUR, sources, parseFeed, openStore, startCollector, fetchXml };
