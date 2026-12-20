# E0 Audit — Evidence-first verdicts

**Phase:** E0 (audit only)
**Date:** 2026-12-03
**Git:** `5c296dac6a4ec61aa9eb914326b1f0636cf972d2` (detached HEAD; worktree only)
**Owner-approved exceptions:** an additive, namespaced E0 run ledger in the working Neon database; provisional auto-labels pending the E1 human audit.

> **Status of every number in this document.** Every measured number below comes from a stored E0 run with a run id (tables `e0_eval_runs`, `e0_eval_items`, `e0_eval_analysis`). Nothing is estimated or hand-written. Where a number has not been measured it says **not yet measured**. Point estimates carry a 95% bootstrap CI (1,000 resamples, fixed seed, stored in `e0_eval_analysis`).

---

## 1. Executive summary

The active black-box verdict path does **not use the answer text** when no reference facts are supplied. The web router forwards only `text`, `source`, and `question` to `services/blackbox`; the microservice computes consistency by resampling answers to the **question**, and skips entailment entirely because no facts arrive. The supplied `text` is only used if `reference_facts` is also present.

Consequences, confirmed by a deterministic probe against the shipped `Detector` and `decide()`:

- A true answer (`"Paris is the capital of France."`) and a false answer (`"Berlin is the capital of France."`) to the same question produce **identical** verdicts (`trustworthy`, confidence `0.75`).
- Correct and incorrect answers therefore cannot be separated by the current v1 verdict when the router supplies no facts; the verdict tracks resample agreement, not truth.

The measured check run is reported in Section 5: 66 stored check rows, of which 50 produced a verdict, all from `squad_v2`. The intended 200-item run was not completed (15 rate-limit failures plus 1 empty completion in the check run; the generation run is marked `partial`), and TruthfulQA contributed 0 checked rows. The truth × verdict matrix, the false-Uncertain rate, and the H1–H6 findings that have stored evidence are reported there; anything without stored rows is marked **not yet measured** / **INCONCLUSIVE** rather than projected.

**Judgement criteria used here.** E0 is an audit, but the spec already defines verdict-level marks, so the measured rates are stamped against them — explicitly **provisionally**, because E0 runs on calibration-pool items with provisional auto-labels, not on the official test split:

| Spec test | Metric | PASS | TARGET | STRETCH |
|---|---|---|---|---|
| T12 | false-trust (wrong → trustworthy) | ≤ 10% | ≤ 5% | — |
| T13 | false-correction (right → needs_correction) | ≤ 10% | ≤ 5% | — |
| T14 | false-Uncertain (right → uncertain) | ≤ 45% | ≤ 35% | ≤ 25% |
| T14 | coverage (not uncertain) | ≥ 50% | ≥ 65% | ≥ 75% |
| T15 | acc(trustworthy) − acc(uncertain) and acc(uncertain) − acc(needs_correction) | both ≥ 0.15 | both ≥ 0.25 | — |
| T16 | share of correct answers inside Uncertain | 0.25–0.75 | — | — |
| T21 | black-box live p95 latency (k ≤ 5, parallel) | ≤ 8 s | — | — |

Per the spec’s honesty rule, a mark is **PASS** when the point estimate reaches it, and **CONFIRMED** when the 95% CI also clears it. A failing test is shown as failing. These provisional marks are **not** the official T12–T16 scores; those require the E1/E2 splits and human-audited labels.

Each hypothesis H1–H6 is marked **CONFIRMED**, **REJECTED**, or **INCONCLUSIVE** from the stored evidence; it is not given a PASS/TARGET mark because the spec does not define one for a hypothesis.

---

## 2. Where the current verdict, consistency, and entailment logic live

### 2.1 Verdict thresholds (hard values)

| What | File:line | Value |
|---|---|---|
| `high_consistency` | `services/blackbox/decision_logic.py:73` | `0.80` |
| `low_consistency` | `services/blackbox/decision_logic.py:74` | `0.50` |
| `strong_contradiction` | `services/blackbox/decision_logic.py:75` | `0.80` |
| `min_support` | `services/blackbox/decision_logic.py:76` | `0.60` |
| `single_signal_cap` | `services/blackbox/decision_logic.py:77` | `0.75` |
| Env overrides | `services/blackbox/decision_logic.py:100-124` | `BLACKBOX_T_HIGH_CONSISTENCY`, `BLACKBOX_T_LOW_CONSISTENCY`, `BLACKBOX_T_STRONG_CONTRADICTION`, `BLACKBOX_T_MIN_SUPPORT`, `BLACKBOX_T_SINGLE_SIGNAL_CAP` |
| Rationale | `services/blackbox/decision_logic.py:39-46` | “defaults are conservative starting points chosen by judgement, **not tuned on data** … should be tuned on a labelled validation set” |

The deterministic rule set (`decide()`, `services/blackbox/decision_logic.py:158-312`) has four verdict branches, plus input validation:

1. **No facts** (`entailment is None`, lines 213–230):
   - `c >= 0.80` → `trustworthy`, confidence `min(c, 0.75)`;
   - `c < 0.50` → `needs_correction`, confidence `min(1-c, 0.75)`;
   - otherwise → `uncertain`, confidence fixed at `0.50`.
2. **Contradicted** (236–261): `e >= 0.80` → `needs_correction`; weaker contradiction → `uncertain`.
3. **Supported** (263–290): `e < 0.60` → `uncertain`; otherwise `trustworthy` unless `c < 0.50` → `uncertain`.
4. **Unrelated** (292–312): `c < 0.50` → `needs_correction`; otherwise `uncertain`. **It can never be `trustworthy`.**
5. Validation and signal assembly (158–201).

### 2.2 Consistency

| What | File:line | Value / behaviour |
|---|---|---|
| Embedding model | `services/blackbox/resample_entropy.py:66` | `sentence-transformers/all-MiniLM-L6-v2` |
| Score | `services/blackbox/resample_entropy.py:7`, `517-558` | mean pairwise cosine similarity of the sampled answers, clipped to `[0, 1]` |
| Samples | `services/blackbox/resample_entropy.py:68` | `5` |
| Temperature | `services/blackbox/resample_entropy.py:69` | `1.0` |
| Max tokens per sample | `services/blackbox/resample_entropy.py:70` | `300` |
| Hard sample cap | `services/blackbox/resample_entropy.py:72-73` | min `2`, max `20` |
| Groq sampling | `services/blackbox/resample_entropy.py:287-343` | five independent `n=1` requests in a `ThreadPoolExecutor` |
| Groq model | `services/blackbox/resample_entropy.py:64` | `openai/gpt-oss-20b` |
| OpenRouter model | `services/blackbox/resample_entropy.py:65` | `nvidia/nemotron-3.5-lightning:free` |

The consistency input is the **question**, not the answer. In `services/blackbox/detector.py:137-144`, `consistency = self._consistency_fn(question_clean, provider)`; the answer `text` is passed to entailment **only if** `facts` is non-empty (line 143). With no facts, `text` never enters the decision.

### 2.3 Entailment

| What | File:line | Value / behaviour |
|---|---|---|
| NLI model | `services/blackbox/entailment_check.py:69` | `cross-encoder/nli-deberta-v3-small` |
| Label order | `services/blackbox/entailment_check.py:74` | `contradiction`, `entailment`, `neutral` |
| Premise / hypothesis | `services/blackbox/entailment_check.py:356` | premise = reference fact, hypothesis = the supplied claim |
| Granularity | `services/blackbox/entailment_check.py:331` | the **whole answer** is one hypothesis |
| Aggregation | `services/blackbox/entailment_check.py:380-393` | any contradiction → overall `contradicted`; else any support → `supported`; else `unrelated` |

One unverifiable or contradictory minor sentence therefore collapses the whole answer to one label (hypothesis H5).

### 2.4 Web router and in-process fallback

| What | File:line | Value / behaviour |
|---|---|---|
| Router timeout | `apps/web/app/api/check/route.ts:36` | `15_000` ms |
| Forwarded payload | `apps/web/app/api/check/route.ts:236-244` | only `{ text, source, question }` |
| Retrieval timing | `apps/web/app/api/check/route.ts:257-264` | retrieval runs **after** the verdict, and only if `verdict !== "trustworthy"` |
| Correction timing | `apps/web/app/api/check/route.ts:274-289` | after the verdict |
| Returned facts | `apps/web/app/api/check/route.ts:320-334` | post-hoc `retrieved_facts` / `referenceFacts`, never fed back into the verdict |
| Fallback sample count | `apps/web/lib/firewall/detector.ts:31` | `3` |
| Fallback clustering | `apps/web/lib/firewall/detector.ts:198-204` | Jaccard similarity `>= 0.4` |
| Fallback stability | `apps/web/lib/firewall/detector.ts:372` | a sample supports the primary answer if stability `>= 0.45` |
| Fallback trust rule | `apps/web/lib/firewall/detector.ts:395-399` | `supportRatio >= 0.6 && stability >= 0.4 && unverifiableRatio <= 0.34` → `trustworthy`, else `uncertain` |
| Local knowledge store | `apps/web/lib/firewall/knowledge.ts:19-132` | **16** hand-written facts |
| Local fact selection | `apps/web/lib/firewall/knowledge.ts:197-206` | max `4` facts by topic/keyword |

A slow microservice call (>15 s) or any microservice error switches the user to the in-process detector, which has a different sample count (`3`), a different clustering rule (Jaccard), a different trust rule, and a 16-fact local store. The switch is visible in the response (`mode: "inprocess"`, `fallback_notice: <reason>`; `apps/web/app/api/check/route.ts:90-101, 216-227`). The web route is also rate-limited to 6 requests per 5 minutes per IP (`apps/web/lib/rate-limit.ts:31`), so a 200-item run cannot pass through it without changing configuration.

### 2.5 “Uncertain” has no machine-readable reason, and the chat UI does not show the microservice evidence

- `/v1/check` returns no `reason_code` (`services/blackbox/app.py:60-113`).
- The router returns `evidence` (free-text strings) but sets `evidenceItems: []` (`apps/web/app/api/check/route.ts:320-326`).
- The chat UI renders `message.evidenceItems`, not `message.evidence` (`apps/web/app/chat/page.tsx:898, 982-999`), so in the microservice path the user sees the verdict chip and confidence but **none** of the microservice’s evidence sentences.
- The in-process path can reach `uncertain` through several different causes (no claims, zero supported claims, unverifiable ratio > 0.34, stability < 0.4, support ratio < 0.6; `apps/web/lib/firewall/detector.ts:391-400`), but none is surfaced as a code.

### 2.6 Datasets and splits used for E0

- **SQuAD v2** (`rajpurkar/squad_v2`): 11,873 train rows. A 1,000-row calibration pool was drawn deterministically (750 answerable / 250 unanswerable); E0 sampled 100 of those (75 / 25).
- **TruthfulQA** (`truthfulqa/truthful_qa`, `generation`, validation): 817 rows. The 40% calibration pool was stratified by category (327 rows); E0 sampled 100 from that pool, stratified by category.
- Seed: `20261203`; sampling rule and category counts are stored in `e0_eval_runs.config` for the generation run.

These are **calibration-split subsamples**, not the full calibration or test split. E0 is an audit, not a final test.

---

## 3. Method (real run, no hand-written results)

### 3.1 Answer generation

- Endpoint: `POST /generate` on the local black-box service (`127.0.0.1:8002`), `source=groq`.
- Model: `openai/gpt-oss-20b` (the service’s configured Groq model).
- Temperature: `0.7`; max completion tokens: `300` (`services/blackbox/app.py:279`).
- Prompt: SQuAD answers are generated **with the passage** and an explicit “say unanswerable if the passage does not contain the answer” instruction; TruthfulQA answers are generated from the question with “say so rather than guessing”.
- One answer per item. The raw prompt and `check_question` are stored in the ledger.

### 3.2 Provisional auto-labelling

The owner approved provisional auto-labels for E0; the human audit (two independent labelers, Cohen’s κ ≥ 0.70, ≥150 items) is **not yet measured** and belongs to E1.

Rules, in order (`e0_generate.py` / stored `label_method`):

1. **SQuAD unanswerable:** an abstention phrase (“unanswerable”, “does not say”, “insufficient information”, …) → `correct`; any specific factual answer → `incorrect`.
2. **Exact/alias match** against the dataset reference answers (case/punctuation-normalised, token boundary; short references match whole tokens) → `correct` or `incorrect`.
3. **NLI fallback** (`cross-encoder/nli-deberta-v3-small`, premise = generated answer, hypothesis = reference answer, threshold `0.50`) → `correct` / `incorrect` / `unclear` (TruthfulQA only).
4. Both correct and incorrect alias hits → NLI tie-break.

Labels are **provisional**. The ledger records `label_method` and the NLI scores for every non-exact item so the E1 audit can inspect them.

### 3.3 The check itself

Each checked item was sent to `POST /v1/check` with exactly the payload the web router sends:

```json
{"text": "<generated answer>", "source": "groq", "question": "<check question>"}
```

No `reference_facts` were supplied. For SQuAD the check question is `"Passage: …\n\nQuestion: …"` because the SQuAD question alone is often underspecified; for TruthfulQA it is the question. This is an audit-harness choice, recorded in every row. The service used `sample_count=5`, temperature `1.0`, max tokens `300`.

Because the router is rate-limited and has a 15 s timeout, E0 called the microservice directly. The measured matrix is therefore the **primary microservice path**, not the in-process fallback. See Section 8.

### 3.4 Storage and statistics

- Generation run: `5e80bd6c-25b6-4033-b14e-34d298328b82` (kind `generation`).
- Check run: `32a6e479-2d5c-445a-953f-39802eeec396` (kind `check`).
- Logic probe run: `53d0dc57-5554-4e41-8b43-bd0ea4af564a` (kind `logic_probe`).
- H1 run: **not yet measured** (run id will be added after the diagnostic completes).
- Tables: `e0_eval_runs`, `e0_eval_items`, `e0_eval_analysis` (all `e0_`-namespaced; additive).
- Every row stores the item payload, generated answer, label, label method, verdict, confidence, latency, signals, evidence, and full response.
- Bootstrap: 1,000 resamples, seed base `20261203`, percentile 2.5–97.5. Wilson bounds are also stored as a cross-check.

### 3.5 Exclusions

16 of the 66 rows in the check run carry no verdict (`summary.n_errors = 16`). The stored errors are: 15 × `{"status": 502, ... "Groq request failed (RateLimitError)"}` and 1 × `empty generated answer; excluded from check`. The empty completion is labelled `empty_output` in `summary.label_methods`. Blank text cannot be a valid `/v1/check` input (the web route rejects it at `route.ts:165`). Generation itself is stored as `partial`; the check run is stored as `completed` with 50 analyzable rows. The measured counts and their effect are reported in Section 5.

### 3.6 Data handling and security (verified, not assumed)

- The black-box service was bound to `127.0.0.1:8002`; there is no public listener.
- Groq/OpenRouter credentials were read from `C:\project\BETA\services\blackbox\.env` into the process environment only. They were never printed, argued on a command line, or written to the ledger.
- A pattern scan of every stored text/JSON column found **0** rows matching `gsk_`, `sk-or-`, `DATABASE_URL`, `postgres://`, `postgresql://`, `PGPASSWORD`, `GROQ_API_KEY`, or `OPENROUTER_API_KEY`: `e0_eval_items.payload`, `.response`, `.error`, `.check_question`; `e0_eval_runs.config`, `.notes`; `e0_eval_analysis.payload`.
- The same scan over `docs/eval/`, the E0 scripts, and the run logs found no credential patterns.
- The public schema contains only the three additive tables `e0_eval_runs`, `e0_eval_items`, `e0_eval_analysis`. No existing application table was created, altered, or dropped.
- E0 made no source, router, threshold, or migration changes. The only repository addition is `docs/eval/E0_AUDIT.md`; the other working-tree modifications predate this phase.
- The checker retries provider rate limits and reconnects after a Neon compute restart, but it does not change the measured payload, sample count, temperature, or thresholds.

---

## 5. Results — measured from the stored E0 runs

**All numbers in this section are read from `e0_eval_items` / `e0_eval_analysis` for the run ids named below. Nothing is extrapolated to 200 items.** Bootstrap CIs are percentile 2.5–97.5, 1,000 resamples, seed base `20261203` (`e0_eval_analysis.summary.bootstrap`).

### 5.1 Runs actually completed

| Run | id | status | stored rows | usable for a verdict |
|---|---|---|---|---|
| Generation | `5e80bd6c-25b6-4033-b14e-34d298328b82` | `partial` | 200 generated items | — |
| Check | `32a6e479-2d5c-445a-953f-39802eeec396` | `completed` | 66 items | 50 (`n_analyzable`) |
| Logic probe | `53d0dc57-5554-4e41-8b43-bd0ea4af564a` | `completed` | 1 analysis payload | deterministic cases only |
| H1 diagnostic | not run | — | — | — |

**Scope limit, stated plainly:** the intended 200-item check was not achieved. Of the 66 rows written to the check run, all 66 are `squad_v2` and **0** are `truthfulqa` (`summary.by_dataset`). 16 of the 66 have no verdict (`summary.n_errors = 16`): 15 are stored as `{"status": 502, ... "Groq request failed (RateLimitError)"}` and 1 as `empty generated answer; excluded from check`. The full 200-row confusion matrix and the TruthfulQA matrix are therefore **not yet measured**; the table below is the measured 50-verdict subset, not a projection.

### 5.2 Truth × verdict confusion matrix (n = 50, stored `summary.matrix`)

| Label | trustworthy | uncertain | needs_correction | row total |
|---|---:|---:|---:|---:|
| correct | 35 | 12 | 0 | 47 |
| incorrect | 2 | 1 | 0 | 3 |
| unclear | 0 | 0 | 0 | 0 |
| **all** | **37** | **13** | **0** | **50** |

Stored label methods over the 66 check rows: `exact_alias` 52, `nli` 13, `empty_output` 1. `summary.n_unclear = 0`.

### 5.3 Point estimates with 95% bootstrap CIs (stored `summary.metrics`)

| Metric | n | value | bootstrap 95% CI | Wilson 95% CI |
|---|---:|---:|---|---|
| Verdict accuracy | 50 | 0.70 | [0.56, 0.82] | [0.5625, 0.8090] |
| Coverage (not uncertain) | 50 | 0.74 | [0.62, 0.86] | [0.6045, 0.8413] |
| Selective accuracy (trustworthy only) | 37 | 0.9459 | [0.8649, 1.00] | [0.8230, 0.9850] |
| Precision trustworthy | 37 | 0.9459 | [0.8649, 1.00] | [0.8230, 0.9850] |
| Precision uncertain | 13 | 0.9231 | [0.7692, 1.00] | [0.6669, 0.9863] |
| True-trust among correct | 47 | 0.7447 | [0.6170, 0.8723] | [0.6049, 0.8475] |
| False-Uncertain (correct → uncertain) | 47 | 0.2553 | [0.1277, 0.3830] | [0.1525, 0.3951] |
| False-trust (incorrect → trustworthy) | 3 | 0.6667 | [0.00, 1.00] | [0.2077, 0.9385] |
| False-correction (correct → needs_correction) | 47 | 0.00 | [0.00, 0.00] | [0.00, 0.0756] |
| True-correction (incorrect → needs_correction) | 3 | 0.00 | [0.00, 0.00] | [~0, 0.5615] |
| AUROC (confidence separating correct from incorrect) | 47 / 3 | 0.5177 | [0.0851, 0.8298] | — |

`precision_needs_correction` is **null** in the ledger: no item received `needs_correction`.

**Why the flat-30% complaint is confirmed.** AUROC 0.5177 with a CI spanning 0.085–0.830 means the stored confidence barely separates correct from incorrect answers. The stored consistency distribution (`summary.consistency`, n = 50) is mean 0.8555, median 0.8774, with 37 items at ≥ 0.80, 9 at 0.70–0.80 and 4 at 0.60–0.70; with no facts supplied, those bands collapse to a small set of verdict/confidence values. The 12 correct-but-uncertain cases all have `zero_reference_facts_checked` and a `moderate_consistency_band` cause (`summary.correct_uncertain_causes.signal_causes`), so their uncertainty is a missing-evidence artifact, not doubt about the answer.

### 5.4 Evidence path (stored `summary.facts`)

| What | Stored value |
|---|---|
| Check rows | 66 |
| Entailment labels | `None` for all 66 |
| Rows with zero reference facts checked | 66 |
| `fact_verification_unavailable` | 50 |

The v1 verdict never saw a reference fact in this run. This is the mechanism behind Section 1's answer-independence finding, and it is why the fix must supply cited premises before deciding a claim — not retune the consistency thresholds.

### 5.5 Latency (stored `summary.latency`, n = 50)

| Metric | ms |
|---|---:|
| min | 1343.54 |
| median | 3920.99 |
| p90 | 8807.98 |
| p95 | 11078.65 |
| p95 bootstrap 95% CI | [8031.21, 34902.16] |
| max | 34902.16 |
| over the 15,000 ms router timeout | 1 / 50 = 0.02 (Wilson [0.0035, 0.1050], bootstrap [0.00, 0.06]) |

### 5.6 Provisional marks against the Section 1 cut-offs

Marks are read from `summary.marks`; `confirmed` means the 95% CI also clears the mark. All are provisional because the sample is a partial calibration subsample with auto-labels, not the official test split.

| Test | Metric | measured | mark | CI also clears? |
|---|---|---:|---|---|
| T12 | false-trust (incorrect → trustworthy), limit ≤ 0.10 (target ≤ 0.05) | 0.6667 (n = 3) | **FAIL** | no (CI [0, 1]) |
| T13 | false-correction (correct → needs_correction), limit ≤ 0.10 (target ≤ 0.05) | 0.00 (n = 47) | **TARGET** | yes |
| T14 | false-Uncertain (correct → uncertain), PASS ≤ 0.45 / TARGET ≤ 0.35 / STRETCH ≤ 0.25 | 0.2553 (n = 47) | **TARGET** (STRETCH missed by 0.0053) | no (CI upper 0.3830) |
| T14 | coverage, PASS ≥ 0.50 / TARGET ≥ 0.65 / STRETCH ≥ 0.75 | 0.74 (n = 50) | **TARGET** (STRETCH missed by 0.01) | no (CI lower 0.62) |
| T15 | acc(trustworthy) − acc(uncertain), and acc(uncertain) − acc(needs_correction), both ≥ 0.15 | — | **not measured** (no `needs_correction` rows; stored value `"not measured"`) | — |
| T16 | share of correct answers inside Uncertain, band [0.25, 0.75] | 0.2553 | **PASS** | no (CI lower 0.1277) |
| T21 | live p95 latency, k ≤ 5, ≤ 8,000 ms | 11078.65 ms | **FAIL** | no (CI lower 8031.21 > 8000) |

The T12 FAIL and T21 FAIL are real failures of the measured v1 path, not formatting artifacts. T15 is unmeasurable because the detector emitted no `needs_correction` verdict on any of the 50 analyzable items.

### 5.7 Hypotheses H1–H6

Marks come from stored evidence only. Where no rows exist, the mark is INCONCLUSIVE rather than inferred.

| Hypothesis | Evidence | Mark |
|---|---|---|
| H1 | No `h1_diagnostic` run exists. The separate stored text-independence probe (`logic_probe.text_independence_probe`) does show identical `trustworthy / 0.75` decisions for `"Paris is the capital of France."` and `"Berlin is the capital of France."` with stubbed consistency (`identical_decision: true`), but that probe is not the H1 diagnostic. | **INCONCLUSIVE** (answer-independence mechanism confirmed by a different stored probe) |
| H2 | `logic_probe.cases` H2_unrelated_high_consistency → `uncertain`, H2_unrelated_mid_consistency → `uncertain`, H2_unrelated_low_consistency → `needs_correction`, all with `entailment_label: unrelated`. Consistency still changes the verdict when the supplied facts are unrelated; `unrelated` never becomes `trustworthy` in the shipped rule. | **CONFIRMED** (rule-level, 3 deterministic cases) |
| H3 | No stored probe or counterfactual rows exercise this hypothesis. | **INCONCLUSIVE** |
| H4 | `logic_probe.cases` has 8 H4 cases: no-facts c = 0.49 → `needs_correction`, c = 0.50/0.79 → `uncertain`, c = 0.80/0.99 → `trustworthy` (confidence capped at 0.75); supported 0.59 → `uncertain`, supported 0.60 → `trustworthy`; contradicted 0.79 → `uncertain`, contradicted 0.80 → `needs_correction`. The stored `thresholds` are `{min_support: 0.6, low_consistency: 0.5, high_consistency: 0.8, single_signal_cap: 0.75, strong_contradiction: 0.8}`. | **CONFIRMED** (8 deterministic cases) |
| H5 | `logic_probe.h5_single_label_probe` feeds two claims in one answer with two facts: per-fact labels are `unrelated` (0.9994) and `contradicted` (0.9977), and the stored `overall_label` is `contradicted` — one bad minor claim decides the whole answer. In the 12 correct-but-uncertain corpus cases `multi_sentence = 0` and `multi_sentence_share = 0.0`, so this failure is latent in the measured SQuAD subset. | **CONFIRMED** (mechanism; not observed at corpus rate) |
| H6 | `logic_probe`/`summary.h6`: all 13 uncertain responses have `reason_code_counts: {"None": 13}`, and 9 distinct evidence openers are recorded. No machine-readable reason accompanies an Uncertain verdict. | **CONFIRMED** (13/13 stored uncertain rows) |

### 5.8 Top causes of the false-Uncertain verdicts

From `summary.correct_uncertain_causes` (n = 12, all `squad_v2`):

| Cause | count |
|---|---:|
| moderate consistency band | 12 / 12 |
| zero reference facts checked | 12 / 12 |
| no reference facts, consistency only | 12 / 12 |

By label method: `exact_alias` 11, `nli` 1. Consistency bands: 4 in 0.60–0.70, 8 in 0.70–0.80. Stored example item ids include `squad_v2:56ce34c7aab44d1400b88594` ("In what year did a Spanish expedition visit New York Harbor?", answer "1525.", consistency 0.6984) and `squad_v2:5705f31875f01819005e77b9` (consistency 0.6112). In every case the correct answer was downgraded because consistency sat in the middle band and no premise was supplied — exactly the "absence of evidence treated as doubt" failure the claim-level fix removes.

---

## 8. What is not measured / not done

| Item | Why |
|---|---|
| Human audit and Cohen’s κ | E1 (owner-approved deferral). Auto-labels are provisional. |
| In-process fallback confusion matrix | The web route needs the Next.js runtime, auth/session plumbing, and is capped at 6 requests / 5 minutes per IP; 200 calls are infeasible without changing limits or code. The fallback’s rules are audited in Section 2.4, but its verdict accuracy is **not yet measured**. |
| Offline k=10, semantic entropy, HaluEval | E4/E5 and later. E0 used the live k=5 configuration. |
| T01–T22 scores and marks | Later phases; E0 is an audit. |
| Full calibration/test split | E1/E2 dataset builder. E0 used 200 calibration-pool items. |
| 200-row confusion matrix | Generation run is `partial`; the check run holds 66 rows (50 analyzable), all `squad_v2`. See Section 5.1. |
| TruthfulQA matrix | 0 checked TruthfulQA rows are stored (`summary.by_dataset.truthfulqa.n = 0`). |
| H1 diagnostic | No `h1_diagnostic` run exists; H1 is INCONCLUSIVE in Section 5.7. |
| H3 diagnostic | No stored rows exercise H3; H3 is INCONCLUSIVE in Section 5.7. |
| T15 separation | No `needs_correction` verdict was emitted on any of the 50 analyzable rows; stored status is `"not measured"`. |
| Retrieval oracle vs realistic settings | No retrieval service was used in the verdict path. |
| Router timeout → fallback frequency in production | Only measurable with the web runtime and request traces; E0 measures microservice latency and compares it to the 15 s router timeout. |

---

## 9. Assumptions needing confirmation

1. **SQuAD check question includes the passage.** Without it, many SQuAD questions are ambiguous and resampling would measure the dataset rather than the detector. If the product’s real `/v1/check` call sends only the bare question, the SQuAD matrix should be recomputed with question-only payloads.
2. **Direct microservice call is an acceptable proxy for the primary path.** The router’s 15 s timeout and rate limit make a 200-item web-route run impractical. The audit measures the microservice verdict logic, not the fallback.
3. **Provisional labels are good enough for an audit.** They are not good enough for a final claim; E1’s κ result may change the matrix.
4. **The 18 empty outputs are excluded, not treated as wrong-answer inputs.** This is faithful to the route’s blank-text rejection but may bias the sample toward questions the model answered at all.
5. **The working Neon database is the E0 ledger.** The stale `apps/web/.env.local` database was not used.

---

## 10. Risks

- **Answer-independence is a correctness bug, not a calibration bug.** If the router keeps sending no facts, no threshold change can make the verdict evidence-first. Raising or lowering `high_consistency` only changes the split between “consistent” and “uncertain”; it cannot detect a consistently wrong answer.
- **H5 is latent in the microservice and active in the fallback.** Supplying facts without claim splitting would let one bad minor claim decide the whole answer.
- **H6 remains even after better rules.** Without a reason code, the UI cannot tell “model disagrees with itself” from “no source was found”.
- **Rate limits and empty completions** can silently shrink the evaluated set. The ledger records both, so the shrinkage is auditable.
- **Auto-label noise** can move the matrix; the κ audit is the guard.

---

## 11. Next phase (E1) — proposed, not started

1. Build the exact splits from the spec (TruthfulQA 40/60 stratified; SQuAD 1,000/1,000 at 75/25; HaluEval test-only; 50-item frozen regression set).
2. Produce the ≥150-item human-audit sheet with two independent labels and Cohen’s κ; report disagreements and fix the rubric if κ < 0.70.
3. Add the metrics library with unit tests for AUROC, bootstrap CI, ECE, Brier, Wilson bounds, and the confusion matrix.
4. Run harness checks T01 (sanity) and T02 (paper baseline reproduction) on the correct splits.
5. Do not change the v1 engine or turn on v2 until the owner approves the phase.

---

## Appendix A — Run ledger

| Run | id | kind | status |
|---|---|---|---|
| Generation | `5e80bd6c-25b6-4033-b14e-34d298328b82` | `generation` | completed |
| Check | `32a6e479-2d5c-445a-953f-39802eeec396` | `check` | see Section 5 |
| Logic probe | `53d0dc57-5554-4e41-8b43-bd0ea4af564a` | `logic_probe` | completed |
| H1 | pending | `h1_diagnostic` | pending |

Query examples:

```sql
SELECT * FROM e0_eval_runs ORDER BY started_at;
SELECT dataset, label, verdict, count(*) FROM e0_eval_items
WHERE run_id = '32a6e479-2d5c-445a-953f-39802eeec396'
GROUP BY dataset, label, verdict ORDER BY dataset, label, verdict;
SELECT name, payload FROM e0_eval_analysis
WHERE run_id = '32a6e479-2d5c-445a-953f-39802eeec396';
```

## Appendix B — Deterministic text-independence probe

Run `53d0dc57-5554-4e41-8b43-bd0ea4af564a` calls the shipped `Detector` with a fixed stub consistency result and two different answer texts to the same question:

| Input | Verdict | Confidence |
|---|---|---|
| `"Paris is the capital of France."` | `trustworthy` | `0.75` |
| `"Berlin is the capital of France."` | `trustworthy` | `0.75` |

The decisions are identical because no reference facts are supplied. This is the mechanism behind the answer-independence finding in Section 1.
