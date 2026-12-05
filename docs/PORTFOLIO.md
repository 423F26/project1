# Zwicky Capstone Portfolio

**Course:** ESOF 423 — Group 1  
**Semester:** Fall 2026  
**Institution:** Montana State University  
**Team members (alphabetical):** Charles Smith (chropic); Owen Sanford (oogwaysprophecy732)

## 1. Program

Zwicky is a web application for finding public-company filings and reviewing them in one place. It searches U.S. filings from SEC EDGAR and German company publications from the Unternehmensregister. Users can open filings, run a local passage-level sentiment job, or start a separate financial report from a company page. The homepage also displays recent updates from SEC, BaFin, and ECB feeds.

The source listing is maintained in the [project repository](https://github.com/423F26/project1/tree/main/src), especially [`server.js`](https://github.com/423F26/project1/blob/main/src/server.js), [`company-search.js`](https://github.com/423F26/project1/blob/main/src/company-search.js), and [`company-pages.js`](https://github.com/423F26/project1/blob/main/src/company-pages.js). The full program is too large to reproduce usefully in this document, so the examples and links below point to the relevant implementation.

### Program specifications

- Provide a bilingual English/German web interface and let a user select either the U.S. or German filing market.
- Search U.S. filings by company name, ticker, or CIK, and German publications by company name. Search results can be narrowed by filing/publication type and reporting year; topic filters match titles and source descriptions.
- Display source links and filing metadata. Search is bounded: U.S. results include up to five matching companies with up to eight recent filings each; German search returns up to 30 results from the registry's first results page.
- Let users explicitly select filings and request local passage-level sentiment analysis. English passages are classified with FinBERT; German passages are translated locally before classification. Sentiment describes positive, negative, or neutral wording and is not a bias score.
- Let users manually start a separate financial report from a company's cached filings. The report presents **What changed**, **Bias review**, and **Financial risk profile**, with source-linked evidence and coverage limits.
- Keep filing metadata, feed history, jobs, and reports in local SQLite storage. A separate worker retrieves documents and runs the local models; the web server handles the user interface and requests.

For the detailed system and operating specifications, see [Architecture](ARCHITECTURE.md), [Operations](OPERATIONS.md), and the [financial bias review method](BIAS.md).

Example of the analysis-store interface used by the server:

```js
get(id) {
  if (!UUID.test(id)) return undefined;
  return db.prepare(`SELECT id, market, title, filing_url, status, error,
    result_path, created_at, updated_at, completed_at
    FROM analysis_jobs WHERE id=?`).get(id);
}
```

This method is part of [`openAnalysisStore` in `src/analysis-store.js`](https://github.com/423F26/project1/blob/main/src/analysis-store.js). It validates the requested identifier and retrieves a saved job without placing SQL in the route handler.

## 2. Teamwork

We divided work from the product backlog and usually implemented separate tasks individually. That let each person focus on particular parts of the application, while the other could review the result and suggest changes. We coordinated through the backlog and direct communication, including phone messages. We also worked together on research defining financial-statement bias.

The assignment asks that team members be identified generically, so the contribution summary uses **Team member 1** and **Team member 2**. The estimates below are based on completed backlog work points, not time sheets. Solo completed work totaled 320 points for Team member 1 and 275 for Team member 2. The 75-point shared research task is split equally. This gives 357.5 of 670 points (53.4%) and 312.5 of 670 (46.6%). Work points are an imperfect proxy for time and do not capture task difficulty or unrecorded collaboration.

| Team member | Primary contributions | Estimated share |
| --- | --- | ---: |
| Team member 1 | Initial webpage and repository setup, README, German language toggle, RSS backend and interface, bias-detection prototype, and shared bias research. | 53.4% |
| Team member 2 | Initial web interface and demo features, search-interface updates, RSS filtering, and shared bias research. | 46.6% |

## 3. Design pattern

The storage code uses the <mark>Repository pattern</mark>. In [`src/analysis-store.js`](https://github.com/423F26/project1/blob/main/src/analysis-store.js#L56-L115), `openAnalysisStore` owns the SQLite connection and exposes operations such as `enqueue`, `get`, and `getMany`. The server calls these operations rather than putting job-storage SQL in individual request handlers. The company catalog is also exposed through this store.

This keeps database details and related validation in one place, so request-handling code can focus on the web interaction. Writing SQL directly in every route might have been quicker for the first query, but repeated queries and transaction handling would become harder to update consistently. The repository is a small interface over the database, which suits this project's scale without adding a large framework.

## 4. Technical writing

The technical documents that accompany the program are maintained in the repository:

- [System architecture](ARCHITECTURE.md) describes the services, data flow, request routes, and security boundaries.
- [Operations guide](OPERATIONS.md) explains how to use and run the application, its analysis workflow, and local setup.
- [Financial bias review method](BIAS.md) defines the review areas, evidence expectations, and score limits.
- [Model and software notices](MODEL-NOTICES.md) records model provenance and licensing constraints.

These documents are versioned with the source so setup instructions and design decisions can be revised alongside the application.

## 5. UML

The repository does not contain an original UML diagram that can be verified as having been created before coding. The diagram below is a **retrospective, as-built view** of the implemented system; it should not be mistaken for a pre-coding design artifact. If the team has an original pre-coding diagram, it should replace or accompany this one for the assignment.

```mermaid
classDiagram
    direction LR

    class Browser {
        bilingual filing search
        filing selection
        company and report pages
    }
    class WebServer {
        HTTPS routes
        request validation
        serves UI and APIs
    }
    class CompanySearch {
        searchUs()
        searchGermany()
    }
    class CompanyPages {
        company and report pages
        evidence viewer
    }
    class AnalysisStore {
        enqueue jobs
        read job and catalog data
    }
    class CompanyCatalog {
        companies and filing metadata
        report records
    }
    class WorkerScheduler {
        serialize queued work
        recover interrupted jobs
    }
    class AnalysisWorker {
        retrieve and extract filings
        translate German passages
        classify sentiment
    }
    class ReportWorker {
        compare selected filings
        validate evidence
        generate local report
    }
    class SQLiteDatabases {
        feed history
        companies, filings, jobs, reports
    }
    class PublicSources {
        SEC EDGAR
        Unternehmensregister
        SEC, BaFin, ECB feeds
    }
    class LocalModels {
        translation model
        FinBERT
        report model
    }

    Browser --> WebServer : HTTPS
    WebServer --> CompanySearch : search request
    CompanySearch --> PublicSources : query filings
    CompanySearch --> CompanyCatalog : save metadata
    WebServer --> CompanyPages : company and report routes
    WebServer --> AnalysisStore : analysis APIs
    CompanyPages --> CompanyCatalog : read cached records
    AnalysisStore --> CompanyCatalog : shared catalog
    CompanyCatalog --> SQLiteDatabases : persist metadata
    AnalysisStore --> SQLiteDatabases : persist jobs and artifacts
    WorkerScheduler --> AnalysisWorker : sentiment jobs
    WorkerScheduler --> ReportWorker : report jobs
    AnalysisWorker --> PublicSources : retrieve documents
    AnalysisWorker --> LocalModels : translate and classify
    ReportWorker --> LocalModels : generate report
    ReportWorker --> SQLiteDatabases : save validated report
```

## 6. Design trade-offs

We run document retrieval and model inference in a separate worker instead of inside the web server. This adds setup work, a second process, separate dependencies, and a larger memory requirement. In return, the web server does not need to load the models or wait for a long analysis before serving search and page requests. The worker can also apply its own document-size, time, and storage limits. Keeping model inference local means filing text is not sent to a hosted AI service, but users need a capable machine and the correct model runtime. For this project, we accepted the extra setup in exchange for separating the user-facing service from resource-intensive analysis.

## 7. Software development life cycle model

We used an iterative Agile-style process: planned work in sprints, tracked tasks in a product backlog, and adjusted the interface as we learned more about the project. The backlog made task ownership and progress easier to see, and dividing work into smaller pieces helped us build the search, RSS feed, and analysis features in increments.

The process was not always as iterative as the theory suggests. Some interface and scope decisions came after related parts were already built, which created rework. We were also inconsistent about updating the project artifacts, and maintaining them sometimes felt separate from the implementation work. One example of changing direction was the RSS feed: we initially considered making it configurable by users, then decided that a fixed set of finance-related sources better fit the purpose of the site.

If we started again, we would keep the backlog and sprint planning but test a basic user workflow earlier. Earlier testing could have revealed confusion about filing types, reporting years, and the filing-selection steps before more interface details were built. Overall, the sprint structure gave us a way to divide and review work, while late decisions and uneven artifact updates were the parts that hindered us.
