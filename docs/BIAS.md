# Financial bias review method

This page explains the rules used to shape Zwicky’s financial reports. It is a project methodology, not a regulatory definition or a claim that a company has acted dishonestly.

> **Release status:** Automated reports are experimental and partial. An eligible report may show a preliminary bias score for the material actually reviewed. The optional GLSB demo has six static manual reviews covering every section of the supplied short fictional documents; no external verification or score calibration is claimed. This narrow demo exception does not change automated-report limits. Passage sentiment is never used as a bias finding or score input.

## What counts as bias?

Financial bias is wording, selection, or presentation that hides important financial meaning or steers readers away from a balanced view of evidence. It can affect how a reader understands performance, financial condition, costs, obligations, or risk—even when individual statements are accurate.

Review the document, not a person’s motives. A finding does not prove fraud, dishonesty, or falsity. A score of 100 means only that no qualifying bias was detected in the reviewed material; it does not verify a filing’s accuracy or completeness.

## Review rules

Review relevant text, tables, notes, definitions, and explanations before flagging an issue. Important context may appear elsewhere in the filing or in a comparable period. Cite every filing and period used. A change by itself proves neither bias nor risk.

| Review area | Consider a finding when… |
| --- | --- |
| Clarity | Vague wording, unexplained assumptions, or missing background hides financially important meaning. Explain technical terms even when no penalty applies. |
| Presentation | Loaded language, selective emphasis, misleading comparison, or unjustified certainty steers interpretation. Tone alone is not enough; balance follows evidence, not equal praise and criticism. |
| Claims and comparisons | A claim lacks a stated basis, figures conflict, or a comparison omits a needed period, benchmark, population, or metric definition. Check differences in scope first. |
| Predictions and opinions | A prediction contradicts the document or is presented as guaranteed. A clearly labeled opinion is not penalized merely for uncertainty or missing assumptions. |
| Financial relationships | Disclose identified ownership, pay, business ties, or other incentives. Their existence alone is not a finding; distinguish an author from a host or distributor. |

Figures, named sources, and reasoning can support a claim. An external citation shows attribution, not independent verification. Missing support does not prove a claim false: explain what is missing and why it matters. Flag omissions only when the reviewed documents establish them; do not infer undisclosed facts or relationships.

Use **supported finding** when the documents show the problem and **potential concern** when interpretation is uncertain. Explain the uncertainty. Group repeated evidence of the same problem rather than counting it as separate full findings.

## Score design

The score is designed for the **reviewed filing set**, not the company as a whole: **100 = least detected bias; 0 = most**. Document length, financial risk, and filing changes do not affect it by themselves.

Rate each distinct issue on three equally weighted factors:

| Factor | 0 | 1 | 2 | 3 |
| --- | --- | --- | --- | --- |
| Unclear language | Meaning clear | Slight ambiguity | Meaning substantially obscured | Essential meaning hidden or distorted |
| Steering | None | Mild emphasis | Substantial selective framing | Strongly misleading framing |
| Financial importance | No meaningful effect | Minor context | Important to understanding | Central to performance, condition, costs, obligations, or risk |

Financial importance measures the effect on understanding—not how important the topic sounds. Importance 0 and financial-relationship disclosures carry no penalty. Explaining a technical term is not, by itself, a scored issue.

```text
base penalty = 60 × (language + steering + importance) / 9
issue penalty = base penalty × evidence multiplier × repetition multiplier
total penalty = min(15, sum of importance-1 penalties)
                + sum of importance-2 and importance-3 penalties
bias score = max(0, 100 − total penalty), rounded to the nearest integer
```

- Evidence multiplier: **1** for a supported finding; **0.5** for a potential concern.
- Repetition multiplier: **1** normally; **1.25** only when repetition makes the problem materially more prominent. Explain why.
- Keep intermediate values unrounded; round the final score to the nearest integer, with halves rounded up.
- The 15-point cap applies only to the combined importance-1 penalties. Potential concerns have no separate cap.

Examples under this design: no findings → **100**; only minor issues at their combined cap → **85**; one supported 3/3/3 issue → **40**, or **25** with materially prominent repetition; one potential 3/3/3 concern → **70**.

### When a score must be withheld

Withhold the score for summary-only reports, when no passage received a usable bias review, or when score-relevant model output fails validation. Eligible partial reports show the preliminary score, reviewed passages, and coverage limits. Automated review can miss bias or misinterpret disclosures. The score does not verify accuracy or completeness, establish neutrality, or apply to the company as a whole. The GLSB demo’s static score applies only to its manually reviewed fictional material; it is not independently verified or calibrated. No other human-approved score is published.

## Report structure

1. **What changed** — describe the selected filing’s business, revenue sources, segments, results, financial position, and major disclosed uncertainties. Compare a prior filing when available; identify both filings and periods. Separate reported facts, calculations, and interpretation.
2. **Bias review** — explain findings, source passages, uncertainty, and review limits. Include a score only if the review is eligible.
3. **Financial risk profile** — show separate indicators for liquidity and obligations, debt and leverage, cash flow, and market exposure. Every value needs its unit, period, definition or formula, and source evidence. Missing values remain unavailable; risk is not bias and these indicators are not combined into another score.

Keep the report in one readable flow. Preserve source layout and page references, connect exact evidence to explanations, and use text labels rather than color alone. Keep original passages in their source language; explanations may be English or German. A report is limited to the reviewed documents and is not investment advice or an investor-suitability rating.

## Collection and analysis boundaries

Feed collection saves metadata only. Searching, viewing pages, and changing language do not start analysis. A user must select filings and confirm a report run. The sentiment feature classifies English passages with ProsusAI FinBERT and translates German passages locally before classification. Its output does not identify bias, verify claims, establish document completeness, or affect score eligibility.

Unreachable, unreadable, unsupported, or incomplete documents must not be described as fully analyzed. German sentiment quality has not been validated on reviewed financial-document examples. See [Operations](OPERATIONS.md) for current workflow and [Model notices](MODEL-NOTICES.md) for provenance and licensing.

## Research basis

These sources inform the method; they are not independent evidence about an individual filing:

- [IFRS Conceptual Framework](https://www.ifrs.org/issued-standards/list-of-standards/conceptual-framework/) — neutrality, paragraph 2.15. Full standard access may require a subscription.
- CFA Institute guidance on [misrepresentation](https://www.cfainstitute.org/standards/professionals/code-ethics-standards/standards-of-practice-i-c) and [conflicts of interest](https://www.cfainstitute.org/standards/professionals/code-ethics-standards/standards-of-practice-vi-a).
- SEC guidance on [management discussion and analysis](https://www.sec.gov/rules-regulations/2003/12/commission-guidance-regarding-managements-discussion-analysis-financial-condition-results-operations).
- CFA Institute [behavioral-bias background](https://www.cfainstitute.org/insights/professional-learning/refresher-readings/2026/the-behavioral-biases-of-individuals); Zwicky does not diagnose people.
- [IFRS 7](https://www.ifrs.org/issued-standards/list-of-standards/ifrs-7-financial-instruments-disclosures/) — financial-risk disclosure categories.
