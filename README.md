# BETA
A Hallucination Firewall: Real-Time Detection and Correction of LLM Hallucinations using Sparse Autoencoder Interpretability and Semantic Entropy

## Verdict contract

`/v1/check` keeps its frozen fields — `verdict`, `confidence`, `evidence`, `latency_ms`. Everything added by the accuracy work is optional and additive: `question_type`, `verdict_label`, `verdict_status`, `verdict_text`, `confidence_label`, `claims`, and cited `evidence` items.

Rules applied before a verdict is produced:

- **Route first.** Conversational/greeting/creative/opinion questions are `not_checkable`; no claim extraction, retrieval, NLI, or correction runs. `confidence_label` is `n/a` and frozen `confidence` is `0`.
- **One shared analysis per request.** Retrieval and structured claim extraction run once, then every compared model is judged against the same cited premises.
- **Real identity only.** Duplicate providers serving the same underlying model are collapsed. The notice reads `Counted once: same model as <X>`. One model behind three lanes is one voter, never consensus.
- **Claim-level agreement.** Agreement is computed from claim stances, not Jaccard. Lexical overlap is printed as debug only and never drives a verdict.
- **Evidence beats consensus.** `supported` / `contradicted` requires a cited passage id; without one the claim is `insufficient` and absence of evidence is not treated as doubt.

## Evaluation — real numbers

Two separate evaluations are reported. Do not mix them.

### 1. Offline rule regression + dev-only calibration

Reproduce with:

```bash
cd apps/web
npm test
node scripts/calibrate.cjs
```

`eval/questions.jsonl` holds 200 labelled items (100 dev / 100 test). `eval/thresholds.json` was derived from **dev only** and applied unchanged to test. Results are stored in `eval/calibration_report.json`:

| Split | n | verdict accuracy | route accuracy | false-alarm rate | hallucination catch rate | expected calibration error |
|---|---:|---:|---:|---:|---:|---:|
| dev | 100 | 100.0% | 100.0% | 0.0% | 100.0% | 0.2793 |
| test | 100 | 100.0% | 100.0% | 0.0% | 100.0% | 0.2793 |

Stored dev threshold: **30%** (warn when claim trust is below this percentage; `refuted` always warns).

**How to read these numbers honestly.** This is a deterministic regression fixture for the routing and verdict *rules*, not a measurement of real-world fact-checking accuracy: expected labels were authored from the same rule specification, so 100% checks that the port behaves as specified (including Python banker's rounding and exact model-identity handling). The 22 acceptance tests in `apps/web/tests/accuracy.test.cjs` cover the same rules independently. The elevated ECE (0.2793) reflects that the fixture's trust scores are ordinal policy signals, not calibrated probabilities against its authored label distribution.

### 2. E0 audit (live v1 path, partial run)

Full method, per-metric bootstrap CIs, and hypothesis marks are in `docs/eval/E0_AUDIT.md`, Section 5. Stored run ids: generation `5e80bd6c-25b6-4033-b14e-34d298328b82`, check `32a6e479-2d5c-445a-953f-39802eeec396`, logic probe `53d0dc57-5554-4e41-8b43-bd0ea4af564a`.

Measured from the ledger — **66 check rows, 50 with a verdict, all `squad_v2`; not a 200-item result**:

| Metric | Value | 95% bootstrap CI |
|---|---:|---|
| Verdict accuracy | 70.0% | [56%, 82%] |
| Coverage (not uncertain) | 74.0% | [62%, 86%] |
| False-Uncertain (correct → uncertain) | 25.53% | [12.77%, 38.30%] |
| False-trust (incorrect → trustworthy) | 66.67% (n = 3) | [0%, 100%] |
| False-correction (correct → needs_correction) | 0.0% | [0%, 0%] |
| AUROC of confidence | 0.5177 | [0.0851, 0.8298] |
| p95 latency | 11,078.65 ms | [8,031.21, 34,902.16] |

Confusion matrix (n = 50): correct → trustworthy 35, uncertain 12; incorrect → trustworthy 2, uncertain 1; no `needs_correction` verdicts. All 66 rows had zero reference facts checked and no entailment label — the v1 verdict path never saw a premise. That is the measured cause of the flat, uninformative confidence and the false `UNCERTAIN` verdicts; the accuracy work fixes the path rather than retuning its thresholds.

Provisional marks: T12 **FAIL**, T13 **TARGET** (CI confirmed), T14 false-Uncertain **TARGET** / coverage **TARGET**, T15 **not measured**, T16 **PASS**, T21 **FAIL**. H1 and H3 are **INCONCLUSIVE** (no stored rows); H2, H4, H5 and H6 are **CONFIRMED** from stored probe/corpus evidence. Human audit and Cohen's κ are not yet measured.

## Configuration

API keys stay server-side; nothing in this repository contains a credential. Set `GROQ_API_KEY` and `OPENROUTER_API_KEY` for generation, with optional `GROQ_MODEL` / `OPENROUTER_MODEL`. `INTERNAL_API_KEY`, `AUTH_SECRET`, `DATABASE_URL`, `USAGE_SIGNING_SECRET` and `ADMIN_ACCESS_KEY` are required for the protected paths; `ADMIN_ALLOWED_IPS` is optional. Retrieval uses `EVIDENCE_USER_AGENT` and an optional `WEB_SEARCH_URL` with a `{query}` placeholder.

Admin access has no public login form. It is enforced server-side by role + JWT + proxy checks and a fail-closed `ADMIN_ACCESS_KEY`; a URL alone never grants access.
