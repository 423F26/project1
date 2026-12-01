# Model and software notices

Zwicky runs analysis models locally. The worker image downloads pinned model revisions during its build; at runtime, filing text is not sent to a hosted model or inference provider.

## Models

| Model | Use in Zwicky | Pinned source revision | License |
| --- | --- | --- | --- |
| [ProsusAI FinBERT](https://huggingface.co/ProsusAI/finbert), Prosus AI | Classifies English passages as positive, negative, or neutral | `0bc2ac10dda6929bcb1f77ccc43c7ec5c424f031` | [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) |
| [Helsinki-NLP OPUS-MT de→en](https://huggingface.co/Helsinki-NLP/opus-mt-de-en), OPUS-MT project | Translates German passages locally before sentiment classification; original German is retained | `1a922f3b32a8e809e17a47d4b32142d8105924e5` | [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) |
| [Qwen3-4B-Instruct-2507](https://huggingface.co/Qwen/Qwen3-4B-Instruct-2507), Alibaba Qwen team | Drafts local financial reports; converted to Q4_K_M GGUF | `cdbee75f17c01a7cc42f958dc650907174af0554` | Apache 2.0 |

**Important:** FinBERT’s weights are licensed for non-commercial use; adaptations must follow the same license. Preserve attribution and license terms, and review the license before any commercial deployment. German sentiment, report quality, and target-hardware performance have not been validated to a production-quality standard.

## Runtime and bundled libraries

| Software | Purpose | License / source |
| --- | --- | --- |
| [llama.cpp](https://github.com/ggml-org/llama.cpp) | Local Qwen inference; pinned revision `5851a8e505f4d5fbb183f2847698eb6155d176b7`; loopback-only | MIT |
| [PDF.js](https://github.com/mozilla/pdf.js) | Self-hosted PDF rendering and evidence navigation | Apache 2.0; distributed through pinned `pdfjs-dist` |
| [sanitize-html](https://github.com/apostrophecms/sanitize-html) | Sanitizes saved HTML source documents | MIT |

The report model’s quantized file is built locally from the pinned source checkpoint. The image records its SHA-256 in `/opt/report-model/SHA256SUMS`. Quantization and installation do not establish model accuracy.

Retain the packages’ included license notices when redistributing images. Reports are experimental, partial reviews—not calibrated bias measurements or investment advice. For score eligibility and current coverage limits, see the [financial bias review method](BIAS.md).
