# UI/UX Design Template

Approved direction: Zwicky is a quiet, professional financial reading interface. Simplicity and accessibility come first. Use the product name Zwicky in shared page branding while keeping page titles specific to their content. Follow the team's [bias specification](../BIAS.md); do not invent scores or analysis results. Passage sentiment is an upstream annotation in the manually started, evidence-based report workflow, not a separate capability. Automated reports remain partial. Show only preliminary scores for reviewed material, with coverage and accuracy limits.

## Visual rules

| Token | Value |
| --- | --- |
| OLED canvas / surface | `#000000` / `#121212` |
| Primary / secondary / excerpt text | `#EFEFEF` / `#B8B8B8` / `#D2D2D2` |
| Control border / separator | `#777777` / `#363636` |
| Primary action and focus / action text | `#EFEFEF` / `#000000` |

- Arial/Helvetica body and controls, 16px; labels and metadata generally 14px, with SEC filing metadata currently 13px. Georgia/Times headings: page 40/34/30px desktop/tablet/phone, news section 28px, article 23/22px. Normal weight, sentence case.
- Center content at 1086px maximum. Horizontal gutters: 40px desktop, 24px tablet, 16px phone. No fixed content heights or truncated stories.
- Keep search on the page background. Put the company name and search button first, with no example or placeholder in the field. Put market, filing type, and year below them. Search controls have 8px corners and a 46px minimum height; the company input and submit button are 54px high and stack on phones.
- Keep feed filters visible. Buttons, pagination, and disclosure targets are at least 44px high. Right-align the labeled native English/Deutsch selector and center its text. Show a decorative flag next to each market name.
- Pair the Zwicky home link with a white magnifier. Put the **Help & Documentation** link in the lower-right corner without a footer divider.
- Thin article separators. SEC feed entries use one company heading and compact form, Added, and Published details; other publishers retain their notice titles. At 480px, stack fields/header. Target 320px and zoom without horizontal scrolling.
- No gradients, glow, ornamental charts, invented freshness badges, external fonts, or extra navigation without real destinations.

## Behavior and accessibility

Use visible labels, native controls, semantic headings, underlined links, a skip link, and clear keyboard focus. Target WCAG AA contrast and reflow. Keep copy short; show guidance where it explains a requirement, a limitation, or how to recover. Language and filing market are independent. Both markets share the same company/type/year layout, with types adapted to the source. U.S. mode searches the SEC; Germany mode searches the official Unternehmensregister and notes that some documents require registration.

Keep every existing search input, option, default, saved language (`pageLanguage`), storage-denied fallback, and empty-feed message. Group SEC submissions under a linked company heading; each eligible filing has a linked readable form and labeled Added and Published times in Mountain time. Existing records without first-discovery time are excluded from Recent Filings but remain in company history. Limit each page to eight SEC company groups and 20 display entries; additional eligible SEC filings remain in the More filings disclosure. Filter the rolling previous 24 hours by first discovery before grouping, counts, and pagination; exclude future and unknown first-discovery times. Keep source controls always visible. Other publisher entries show their linked notice title and publisher. Language switching preserves input, selections, and current feed text. Links open in a new tab with `noopener noreferrer` and an accessible description. Remove the subtitle, topic explanation, feed description, and filter disclosure heading.

Keep the Recent Filings feed visible until a search is submitted. Use plain-language company search labels and do not simulate results. Search results stay on the search page; show filings immediately for a single matching company and keep selections when expanding or collapsing groups. Selecting filings hands them to the company page, where only an explicit run starts the unified workflow. Search, page visits, and language changes never enqueue work. Company-name links open the company page. History lives on company pages, never in date overrides on the home feed. Preserve the eight backend feeds, startup/hourly collection, and saved entries on failure. Respect reduced-motion preferences and reflow at 320px and zoom without horizontal scrolling.

Preserve `<!-- FEED_ITEMS -->`, escaping, the single inline script for language and feed controls, its SHA-256 CSP, and `data-cfasync="false"`. Keep feed requests same-origin under CSP. See [Operations](../OPERATIONS.md#use-the-app) for the report pipeline and limits. Company search results show the matching filings and selection controls, including for a single matching company; selection continues on the company page. Company pages show one inline saved report, followed by report history and manual setup using cached filings. Keep an open report visible while a new run is processed. Stage a German upload only against the exact retrieval or extraction failure; staging does not consume it, and only an explicit retry may use it. Source evidence opens a self-hosted PDF viewer or a sanitized, script-free HTML document with linked explanations. XML/TXT use escaped text. The GLSB demo displays its exact static provenance and marks sentiment examples/coverage as illustrative and unmeasured; do not show model revisions or confidence claims. No company-wide score. Page visits, search, collection, and language switches never enqueue work. Preserve selected filings and filters when switching page language. Keep report sections together without tabs. No new dependencies for styling. Exclude mockup examples, carousel controls, and review-stage heights from production.

Lead each company report with its available preliminary score or the reason it is unavailable. Keep the score tied to the reviewed filings. Opening a failed German report directly restores its filing selection for retry; the upload control links to the original registry publication.

On company pages, put bias review first, followed by sourced figures and labeled periods or the specialized ownership view for SEC Forms 3, 4, and 5 and amendments, then financial measures. Keep score limits and filing coverage in the adjacent filing-context card, which follows the results on small screens. Expand original excerpts inline with a link to the filing viewer. Missing measures and withheld scores must be clearly labeled.

## Curation

Compare documentation with actual behavior, remove confirmed orphan artifacts and stale references, and prefer useful content over accumulation. Inspect uncertain files before deleting them.
