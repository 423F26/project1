"use strict";
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const test = require("node:test");
const { JSDOM } = require("jsdom");
const template = readFileSync(
  require.resolve("../public/index.html"),
  "utf8",
).replace(
  "<!-- FEED_ITEMS -->",
  '<p class="feed-status"></p><nav class="feed-pagination" data-total-pages="3" data-sec-count="30" data-other-count="0"><button id="previous-page"></button><div class="page-numbers"></div><span class="page-ellipsis"></span><button id="next-page"></button></nav>',
);
function page(t, saved, denied = false) {
  const dom = new JSDOM(template, {
    url: "https://localhost/",
    runScripts: "outside-only",
  });
  t.after(() => dom.window.close());
  const w = dom.window;
  w.fetch = () => assert.fail("Language changes must not request data");
  if (saved) w.localStorage.setItem("pageLanguage", saved);
  if (denied)
    Object.defineProperty(w, "localStorage", {
      get() {
        throw Error("storage denied");
      },
    });
  w.document.getElementById("us-company").value = "BMW";
  w.document.getElementById("filing-type").value = "quarterly";
  w.document.querySelector("[name=source]").value = "ECB";
  w.eval(w.document.querySelector("script").textContent);
  return w;
}
test("switches both languages without requests or losing company, type, source or year selections", (t) => {
  const w = page(t),
    d = w.document;
  d.getElementById("reporting-year").value = "2025";
  const selector = d.getElementById("language-select");
  selector.value = "de";
  selector.dispatchEvent(new w.Event("change"));
  assert.equal(d.documentElement.lang, "de");
  assert.equal(selector.value, "de");
  assert.equal(
    d.querySelector(".feed-heading").textContent,
    "Aktuelle Berichte",
  );
  assert.equal(d.getElementById("us-company").value, "BMW");
  assert.equal(d.getElementById("filing-type").value, "quarterly");
  assert.equal(d.getElementById("reporting-year").value, "2025");
  assert.equal(d.querySelector("[name=source]").value, "ECB");
  selector.value = "en";
  selector.dispatchEvent(new w.Event("change"));
  d.querySelector('input[name="market"][value="DE"]').click();
  assert.equal(d.getElementById("company-label").textContent, "Company name or EUID");
  assert.equal(d.getElementById("year-label").textContent, "Reporting year");
  assert.equal(d.getElementById("company-search-submit").textContent, "Find filings");
  assert.equal(d.getElementById("us-company").placeholder, "");
  assert.equal(w.localStorage.getItem("pageLanguage"), "en");
  assert.equal(selector.getAttribute("aria-label"), "Language");
  selector.value = "en";
  selector.dispatchEvent(new w.Event("change"));
  assert.equal(d.getElementById("us-company").placeholder, "");
  selector.value = "de";
  selector.dispatchEvent(new w.Event("change"));
  assert.equal(d.getElementById("us-company").placeholder, "");
  d.querySelector('input[name="market"][value="US"]').click();
  d.getElementById("filing-type").value = "quarterly";
  selector.value = "en";
  selector.dispatchEvent(new w.Event("change"));
  assert.equal(d.documentElement.lang, "en");
  assert.equal(d.querySelector(".feed-heading").textContent, "Recent Filings");
  assert.equal(d.getElementById("filing-type").value, "quarterly");
  assert.equal(w.localStorage.getItem("pageLanguage"), "en");
  assert.equal(d.querySelector("[name=from]"), null);
});
test("restores saved language and supports storage denial", (t) => {
  const w = page(t, "de");
  assert.equal(w.document.documentElement.lang, "de");
  assert.equal(
    w.document.querySelector(".search-heading").textContent,
    "Berichte finden",
  );
  const privatePage = page(t, null, true);
  privatePage.document.getElementById("language-select").value = "de";
  privatePage.document.getElementById("language-select").dispatchEvent(new privatePage.Event("change"));
  assert.equal(privatePage.document.documentElement.lang, "de");
  privatePage.document.getElementById("language-select").value = "en";
  privatePage.document.getElementById("language-select").dispatchEvent(new privatePage.Event("change"));
  assert.equal(privatePage.document.documentElement.lang, "en");
});

test("announces search results and localizes search failures", async (t) => {
  const w = page(t);
  w.matchMedia = () => ({ matches: true });
  w.document.getElementById("company-results").scrollIntoView = () => {};
  const filing = {
    accession: "0000000001-26-000001",
    filingDate: "2026-03-01",
    form: "10-K",
    reportDate: "2025-12-31",
    url: "https://www.sec.gov/Archives/edgar/data/1/000000000126000001/filing.htm",
  };
  w.fetch = async () => ({
    ok: true,
    json: async () => ({
      market: "US",
      companies: [{ name: "Example", cik: "0000000001", ticker: "EX", filings: [filing] }],
    }),
  });
  const form = w.document.getElementById("company-search-form");
  form.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
  await new Promise((resolve) => w.setTimeout(resolve, 0));
  const status = w.document.getElementById("search-status");
  assert.equal(status.textContent, "Found 1 company and 1 filing.");

  const language = w.document.getElementById("language-select");
  language.value = "de";
  language.dispatchEvent(new w.Event("change"));
  assert.equal(status.textContent, "1 Unternehmen und 1 Bericht gefunden.");

  w.fetch = async () => ({
    ok: false,
    json: async () => ({ error: "The filing source returned HTTP 502." }),
  });
  form.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
  await new Promise((resolve) => w.setTimeout(resolve, 0));
  assert.equal(
    status.textContent,
    "Berichte konnten nicht gesucht werden. Bitte erneut versuchen.",
  );
});

test("selected and cached search results link to the bilingual company setup without starting sentiment", async (t) => {
  const w = page(t);
  w.matchMedia = () => ({ matches: true });
  w.document.getElementById("company-results").scrollIntoView = () => {};
  const filing = {
    accession: "0000000001-26-000001",
    filingDate: "2026-03-01",
    filingId: "a".repeat(64),
    form: "10-K",
    reportDate: "2025-12-31",
    url: "https://www.sec.gov/Archives/edgar/data/1/000000000126000001/filing.htm",
  };
  const calls = [];
  w.fetch = async (url) => {
    calls.push(url);
    if (url.includes("market=DE")) {
      return {
        ok: true,
        json: async () => ({
          market: "DE",
          cachedOnly: true,
          filings: [{
            company: "Beispiel GmbH",
            companyId: "de-" + "b".repeat(64),
            title: "Jahresabschluss",
            date: "2026-03-01",
            filingId: "c".repeat(64),
            information: "Jahresabschluss zum 31.12.2025",
            url: "https://www.unternehmensregister.de/de/publication?payload=2025",
          }],
        }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        market: "US",
        cachedOnly: true,
        companies: [
          { name: "Example", cik: "0000000001", companyId: "us-0000000001", ticker: "EX", filings: [filing] },
          { name: "Example", cik: "0000000002", companyId: "us-0000000002", ticker: "CA", filings: [] },
        ],
      }),
    };
  };
  const form = w.document.getElementById("company-search-form");
  form.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
  await new Promise((resolve) => w.setTimeout(resolve, 0));

  const group = w.document.querySelector('.search-result-company[data-company-key="us-0000000001"]');
  group.querySelector(".company-toggle").click();
  group.querySelector(".filing-selection-button").click();
  let handoff = group.querySelector(".company-page-link");
  assert.equal(handoff.textContent, "Use selected filings");
  let state = JSON.parse(new URL(handoff.href).searchParams.get("state"));
  assert.deepEqual(state, { primaryId: filing.filingId, priorId: "", additionalIds: [] });
  const emptyGroup = w.document.querySelector('.search-result-company[data-company-key="us-0000000002"]');
  assert.equal(emptyGroup.querySelector(".company-page-link").href, "https://localhost/companies/us-0000000002?lang=en");

  const language = w.document.getElementById("language-select");
  language.value = "de";
  language.dispatchEvent(new w.Event("change"));
  const germanGroup = w.document.querySelector('.search-result-company[data-company-key="us-0000000001"]');
  handoff = germanGroup.querySelector(".company-page-link");
  assert.equal(handoff.textContent, "Ausgewählte Berichte übernehmen");
  state = JSON.parse(new URL(handoff.href).searchParams.get("state"));
  assert.deepEqual(state, { primaryId: filing.filingId, priorId: "", additionalIds: [] });
  assert.equal(new URL(handoff.href).searchParams.get("lang"), "de");
  assert.equal(germanGroup.querySelector(".filing-selection-button").getAttribute("aria-pressed"), "true");
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^\/api\/company-filings\?/);
  w.document.querySelector('input[name="market"][value="DE"]').click();
  form.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
  await new Promise((resolve) => w.setTimeout(resolve, 0));
  assert.equal(w.document.getElementById("selection-count").textContent, "0 ausgewählt");
  const deMarketGroup = w.document.querySelector(`.search-result-company[data-company-key="DE:de-${"b".repeat(64)}"]`);
  deMarketGroup.querySelector(".company-toggle").click();
  deMarketGroup.querySelector(".filing-selection-button").click();
  handoff = deMarketGroup.querySelector(".company-page-link");
  assert.equal(handoff.textContent, "Ausgewählte Berichte übernehmen");
  assert.deepEqual(JSON.parse(new URL(handoff.href).searchParams.get("state")), {
    primaryId: "c".repeat(64),
    priorId: "",
    additionalIds: [],
  });
  language.value = "en";
  language.dispatchEvent(new w.Event("change"));
  const englishGroup = w.document.querySelector(`.search-result-company[data-company-key="DE:de-${"b".repeat(64)}"]`);
  assert.equal(englishGroup.querySelector(".company-page-link").textContent, "Use selected filings");
  assert.equal(new URL(englishGroup.querySelector(".company-page-link").href).searchParams.get("lang"), "en");
  assert.equal(calls.length, 2);
  assert.doesNotMatch(readFileSync(require.resolve("../public/index.html"), "utf8"), /\/api\/analysis-jobs|Analyze selected/);
});

test("restores keyboard focus after numbered feed pagination", async (t) => {
  const w = page(t);
  w.matchMedia = () => ({ matches: true });
  w.document.querySelector(".feed-heading").scrollIntoView = () => {};
  w.fetch = async () => ({
    ok: true,
    json: async () => ({
      html: '<p class="feed-empty" data-de="Keine Berichte.">No filings.</p>',
      totalPages: 3,
      totalCounts: { sec: 30, other: 0 },
    }),
  });
  const button = w.document.querySelector('.page-number[data-page="1"]');
  button.focus();
  button.click();
  await new Promise((resolve) => w.setTimeout(resolve, 0));
  assert.equal(w.document.activeElement.dataset.page, "1");

  const last = w.document.querySelector('#next-page');
  last.focus();
  last.click();
  await new Promise((resolve) => w.setTimeout(resolve, 0));
  assert.equal(w.document.activeElement.dataset.page, "2");

  const previousNumber = w.document.querySelector('.page-number[data-page="1"]');
  const language = w.document.getElementById("language-select");
  previousNumber.focus();
  previousNumber.click();
  language.focus();
  await new Promise((resolve) => w.setTimeout(resolve, 0));
  assert.equal(w.document.activeElement, language);

  language.value = 'de';
  language.dispatchEvent(new w.Event('change'));
  const germanPage = w.document.querySelector('.page-number[data-page="2"]');
  assert.equal(germanPage.getAttribute('aria-label'), 'Seite 3');
  germanPage.click();
  await new Promise((resolve) => w.setTimeout(resolve, 0));
  assert.equal(w.document.querySelector('.feed-empty').textContent, 'Keine Berichte.');
});
