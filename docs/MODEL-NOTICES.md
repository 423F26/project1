# Model and software notices

Zwicky runs analysis models locally. The worker image downloads pinned model revisions during its build; at runtime, filing text is not sent to a hosted model or inference provider.

## Models

| Model | Use in Zwicky | Pinned source revision | License |
| --- | --- | --- | --- |
| [ProsusAI FinBERT](https://huggingface.co/ProsusAI/finbert), Prosus AI | Classifies English passages as positive, negative, or neutral | `0bc2ac10dda6929bcb1f77ccc43c7ec5c424f031` | [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) |
| [Helsinki-NLP OPUS-MT de→en](https://huggingface.co/Helsinki-NLP/opus-mt-de-en), OPUS-MT project | Translates German passages locally before sentiment classification; original German is retained | `1a922f3b32a8e809e17a47d4b32142d8105924e5` | [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) |
| [Gemma 3 270M IT](https://huggingface.co/google/gemma-3-270m-it), Google DeepMind | Drafts local financial reports; converted to Q8_0 GGUF | `ac82b4e820549b854eebf28ce6dedaf9fdfa17b3` | [Gemma Terms of Use](../licenses/GEMMA-TERMS-OF-USE.md) |

The unified report pipeline is English fetch/extract → FinBERT, or German fetch/extract → local pinned OPUS-MT de→en translation → FinBERT. Every selected source must complete its required upstream stages before Gemma starts; any upstream failure makes the entire run unavailable, with no score or company assessment. FinBERT labels and positive, negative, and neutral probabilities are included in Gemma’s actual candidate, reconciliation, and comparison context as annotations, never as bias-judge or score input.

**Important:** FinBERT’s weights are licensed for non-commercial use; adaptations must follow the same license. Preserve attribution and license terms, and review the license before any commercial deployment. Gemma is gated; accept its terms before downloading. The worker image includes Gemma's terms and required notice. By using or redistributing that image, you agree not to use Gemma in violation of the incorporated [Prohibited Use Policy](https://ai.google.dev/gemma/resources/prohibited-use/) or applicable law. Google describes 270M as a model for task-specific fine-tuning, not complex conversational use. Zwicky has not validated report quality or target-hardware performance with this model.

## Runtime and bundled libraries

| Software | Purpose | License / source |
| --- | --- | --- |
| [llama.cpp](https://github.com/ggml-org/llama.cpp) | Local Gemma inference; pinned revision `5851a8e505f4d5fbb183f2847698eb6155d176b7`; loopback-only | MIT |
| [PDF.js](https://github.com/mozilla/pdf.js) | Self-hosted PDF rendering and evidence navigation | Apache 2.0; distributed through pinned `pdfjs-dist` |
| [sanitize-html](https://github.com/apostrophecms/sanitize-html) | Sanitizes saved HTML source documents | MIT |

The report model’s quantized file is built locally from the pinned source checkpoint. The image records its SHA-256 in `/opt/report-model/SHA256SUMS`. Quantization and installation do not establish model accuracy. The [Gemma notice](../licenses/GEMMA-NOTICE.txt) and a copy of the [Gemma Terms](../licenses/GEMMA-TERMS-OF-USE.md) accompany the worker image.

Retain the packages’ included license notices when redistributing images. Automated reports are experimental, partial reviews—not calibrated bias measurements or investment advice. Preliminary scores describe the reviewed material under the [financial bias review method](BIAS.md); they do not verify accuracy or completeness.

The fictional GLSB demo is static and offline: six manually prepared reviews score **85, 52, 40, 73, 37, and 60**. Its exact provenance is “Illustrative sentiment and manually prepared review of fictional filings; no models were run.” Sentiment coverage and examples are illustrative, not measured; the demo makes no model-revision or confidence claims.
