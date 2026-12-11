## Final Release Summary
- The final release of 423F26/project1 (Zwicky) contains two pre-built packages, project1-app and project1-analysis-worker. These packages can be deployed locally in a checkout of the repository or via Docker.
- project1-app contains the full planned WebUI. There is nothing left out of the WebUI that we intended to include.
- project1-analysis-worker, which works alongside project1-app in production, contains the full AI model pipeline and bias / sentiment detection engine.

## Product Backlog
- https://github.com/423F26/project1/tree/main/docs/agile/AGILE_ARTIFACTS.xlsx

## Final Sprint Backlog and Tasks
- The final sprint (Sprint 6) included tasks to refine the WebUI with distinct language, fine tune the Docker container performance options and limits, and introduce a website name and branding, and also produce our first set of analyzed documents. All items were completed.

## Final Burndown Chart
- https://github.com/423F26/project1/tree/main/docs/agile/AGILE_ARTIFACTS.xlsx

## Meeting Notes
- As the final sprint started before Fall Break and ended after Fall Break, the standup meetings for the final sprint mostly revolved around what we needed to get done before the break and reconciling based on the changes made during the break. We ran into a large blocker in the form of the Qwen4B model we initially chose to spearhead bias-detection and report generating. We discovered this model simply took too long and produced unusable results. We were able to discuss using an alternate model, and ultimately ended with a usable proof-of-concept.

## Final Release Evidence
- esof423.csit.help
    - Live deployment
- https://github.com/423F26/project1/blob/main/docs/Project1-Presentation.pptx
    - Presentation slideshow with screenshots and detailed project breakdown.
- Analysis can be run on user-selected documents. Pre-run analyses can be found by searching for "GLSB Productions, Inc." Running analysis pipeline on user-selected documents can sometimes result in no result due to an undiagnosed TypeError, or fail during the fetching phase due to rate limiting by the RSS source providers.
