/**
 * Acceptance tests ported from beta_accuracy/tests/test_accuracy.py.
 * These exercise the exact TypeScript helpers used by /api/check and /api/compare.
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const { modelIdentity, plain, quickQuestionType } = require("../.test-build/textclean.js");
const {
  classifyClaim,
  filterEntities,
  independentModels,
  isCheckable,
  modelConfidence,
  routeQuestion,
  summarize,
  LABELS,
  STATUS_TEXT,
} = require("../.test-build/verdict.js");

const ALL_ASSERT = { gemma: "asserts", groq: "asserts", openrouter: "asserts" };
const THREE_DISTINCT = { gemma: "Gemma-2-2B-it", groq: "openai/gpt-oss-20b", openrouter: "nemotron-3.5-lightning:free" };

test("screenshot 1: three cards were one model", () => {
  const models = { gemma: "openai/gpt-oss-20b", groq: "openai/gpt-oss-20b", openrouter: "gpt-oss-20b" };
  const { kept, duplicates } = independentModels(models);
  assert.deepEqual(kept, ["gemma"]);
  assert.deepEqual(duplicates, { groq: "gemma", openrouter: "gemma" });
});

test("screenshot 1: same model three times is not consensus", () => {
  const { duplicates } = independentModels({ gemma: "gpt-oss-20b", groq: "gpt-oss-20b", openrouter: "gpt-oss-20b" });
  const [verdict, trust] = Object.values(classifyClaim("insufficient", ALL_ASSERT, { duplicates }));
  assert.equal(verdict, "unverified");
  assert.equal(trust, 30);
});

test("screenshot 1: evidence makes it verified, not uncertain", () => {
  const [verdict, trust] = Object.values(classifyClaim("supported", ALL_ASSERT));
  assert.equal(verdict, "verified");
  assert.ok(trust >= 90);
  assert.equal(LABELS.verified, "Verified by sources");
});

test("screenshot 1: three independent models agreeing without evidence is likely_correct", () => {
  const [verdict, trust] = Object.values(classifyClaim("insufficient", ALL_ASSERT));
  assert.equal(verdict, "likely_correct");
  assert.equal(trust, 70);
  assert.ok(trust > 30);
});

test("screenshot 1: two of three agreeing with one silent stays likely_correct", () => {
  const result = classifyClaim("insufficient", { a: "asserts", b: "asserts", c: "silent" });
  assert.deepEqual(Object.values(result), ["likely_correct", 63]);
});

test("screenshot 1: status reads positive when no problems exist", () => {
  const claims = [
    { verdict: "verified", trust: 95 },
    { verdict: "likely_correct", trust: 70 },
  ];
  assert.equal(summarize(claims).status, "likely_correct");
  assert.equal(summarize(claims.slice(0, 1)).status, "all_verified");
  assert.equal(STATUS_TEXT.all_verified, "All claims verified");
});

test("screenshot 1: confidence is computed, never a flat 30%", () => {
  const claims = [
    { stances: { a: "asserts" }, trust: 95 },
    { stances: { a: "asserts" }, trust: 70 },
    { stances: { b: "asserts" }, trust: 10 },
  ];
  assert.equal(modelConfidence(claims, "a"), 82);
  assert.equal(modelConfidence(claims, "b"), 10);
  assert.equal(modelConfidence(claims, "c"), null);
});

test("acceptance: India question with three distinct models and no evidence is likely_correct", () => {
  const { duplicates } = independentModels(THREE_DISTINCT);
  const classified = classifyClaim("insufficient", ALL_ASSERT, { duplicates });
  assert.deepEqual(Object.values(classified), ["likely_correct", 70]);
  const summary = summarize([{ verdict: classified.verdict, trust: classified.trust }], "factual");
  assert.equal(summary.status, "likely_correct");
});

test("acceptance: India question with supported evidence verifies every claim", () => {
  const { duplicates } = independentModels(THREE_DISTINCT);
  const classified = classifyClaim("supported", ALL_ASSERT, { duplicates });
  assert.equal(classified.verdict, "verified");
  const summary = summarize(Object.keys(ALL_ASSERT).map(() => ({ verdict: classified.verdict, trust: classified.trust })), "factual");
  assert.equal(summary.status, "all_verified");
});

test("acceptance: one model behind every lane yields exactly one independent voter", () => {
  const { kept, duplicates } = independentModels({ gemma: "openai/gpt-oss-20b", groq: "gpt-oss-20b", openrouter: "OPENAI/gpt-oss-20b" });
  assert.deepEqual(kept, ["gemma"]);
  assert.equal(Object.keys(duplicates).length, 2);
  assert.equal(`Counted once: same model as ${duplicates.groq}.`, "Counted once: same model as gemma.");
});

test("screenshot 2: conversation questions are not checkable", () => {
  for (const q of ["What was my last question?", "what did I just ask you", "Hello!", "who are you?"]) {
    assert.equal(routeQuestion(q), "conversational", q);
    assert.equal(isCheckable(routeQuestion(q)), false, q);
  }
  assert.equal(summarize([], "conversational").status, "not_checkable");
  assert.equal(summarize([], "conversational").label, "Nothing to fact-check");
});

test("acceptance: not_checkable gates skip claim extraction and evidence", () => {
  const question = "What was my last question?";
  const qtype = routeQuestion(question);
  assert.equal(qtype, "conversational");
  assert.equal(isCheckable(qtype), false);
  assert.deepEqual(filterEntities(["Your", "India"]), ["India"]);
});

test("screenshot 2: factual questions stay checkable", () => {
  for (const q of ["Where is India located?", "When did the Berlin Wall fall?", "Who wrote Hamlet?"]) {
    assert.equal(quickQuestionType(q), null, q);
    assert.equal(routeQuestion(q), "factual", q);
    assert.equal(isCheckable(routeQuestion(q)), true, q);
  }
});

test("screenshot 2: judge label used when deterministic rules do not match", () => {
  assert.equal(routeQuestion("Write a poem about rain", "creative"), "creative");
  assert.equal(routeQuestion("anything", "nonsense"), "factual");
  assert.equal(summarize([], "opinion").label, "Nothing to fact-check");
});

test("screenshot 2: pronoun entities are dropped", () => {
  assert.deepEqual(
    filterEntities(["Your", "India", "india", "THE", "Berlin Wall", "it"]),
    ["India", "Berlin Wall"]
  );
});

test("behaviour: evidence contradictions beat unanimous models", () => {
  const [verdict, trust] = Object.values(classifyClaim("contradicted", ALL_ASSERT));
  assert.equal(verdict, "refuted");
  assert.ok(trust <= 10);
});

test("behaviour: stale source downgrades refuted for time_sensitive", () => {
  assert.equal(classifyClaim("contradicted", ALL_ASSERT, { timeSensitive: true }).verdict, "disputed");
});

test("behaviour: disagreement without evidence is disputed", () => {
  assert.equal(classifyClaim("insufficient", { a: "asserts", b: "contradicts" }).verdict, "disputed");
  assert.equal(classifyClaim("insufficient", { a: "asserts", b: "silent" }).verdict, "unverified");
});

test("behaviour: summary priorities", () => {
  const v = (verdict) => ({ verdict });
  assert.equal(summarize([v("verified"), v("refuted")]).status, "hallucination_detected");
  assert.equal(summarize([v("verified"), v("unverified")]).status, "unconfirmed_claims");
  assert.equal(summarize([]).status, "no_claims");
});

test("cleanup: markdown table and bold are flattened", () => {
  const raw = "India is a country in **South Asia**.\n| Feature | Details |\n|---------|---------|\n| **Region** | South Asia |\n| Latitude | Roughly 8°N to 37°N |\n- Capital: New Delhi";
  const out = plain(raw);
  assert.equal(out.includes("**"), false);
  assert.equal(out.includes("|"), false);
  assert.ok(out.includes("Region: South Asia"));
  assert.ok(out.includes("Latitude: Roughly 8°N to 37°N"));
  assert.ok(out.includes("Capital: New Delhi"));
});

test("acceptance: no markdown reaches claim extraction", () => {
  assert.equal(plain("The Berlin Wall fell on 9 November 1989."), "The Berlin Wall fell on 9 November 1989.");
  assert.equal(plain("2 * 3 * 4 = 24"), "2 * 3 * 4 = 24");
  assert.equal(plain("| Claim | Evidence |\n|---|---|\n| **A** | B |").includes("|"), false);
});

test("cleanup: model identity is taken from the API model string", () => {
  assert.equal(modelIdentity("openai/gpt-oss-20b"), modelIdentity("GPT-OSS-20B"));
  assert.notEqual(modelIdentity("gemma2:2b"), modelIdentity("gemma2:9b"));
});
