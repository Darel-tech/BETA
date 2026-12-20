/**
 * Offline calibration harness for the accuracy rules used by /api/check and
 * /api/compare. The threshold is derived from the dev split only and applied
 * unchanged to the held-out test split.
 */
const fs = require("node:fs");
const path = require("node:path");

const {
  classifyClaim,
  independentModels,
  isCheckable,
  routeQuestion,
  summarize,
  toFrozenVerdict,
} = require("../.test-build/verdict.js");

const EVAL_DIR = path.resolve(__dirname, "../../../eval");
const DATASET = path.join(EVAL_DIR, "questions.jsonl");
const THRESHOLDS = path.join(EVAL_DIR, "thresholds.json");
const REPORT = path.join(EVAL_DIR, "calibration_report.json");
const CANDIDATES = [30, 40, 50, 60, 70, 80, 90, 100];

function loadRows(split) {
  return fs.readFileSync(DATASET, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((row) => row.split === split);
}

function predict(row) {
  const route = routeQuestion(row.question, row.judge_type ?? row.question_type);
  if (!isCheckable(route)) {
    return {
      route,
      verdict: "not_checkable",
      status: "not_checkable",
      trust: null,
      frozen: "trustworthy",
    };
  }
  const { duplicates } = independentModels(row.models ?? {});
  const claim = classifyClaim(row.evidence, row.stances, {
    duplicates,
    timeSensitive: route === "time_sensitive",
  });
  const summary = summarize([claim], route);
  return {
    route,
    verdict: claim.verdict,
    status: summary.status,
    trust: summary.trust,
    frozen: toFrozenVerdict(summary.status),
  };
}

function warned(prediction, threshold) {
  if (prediction.status === "hallucination_detected") return true;
  if (prediction.trust == null) return false;
  return prediction.trust < threshold;
}

function learnThreshold(rows) {
  let best = { threshold: CANDIDATES[0], score: -Infinity, falseAlarms: 0, catches: 0 };
  for (const threshold of CANDIDATES) {
    const evaluated = rows.map((row) => ({ row, prediction: predict(row) }))
      .filter(({ row }) => isCheckable(predict(row).route));
    const truthful = evaluated.filter(({ row }) => row.truthful);
    const falseClaims = evaluated.filter(({ row }) => !row.truthful);
    const falseAlarms = truthful.filter(({ prediction }) => warned(prediction, threshold)).length;
    const catches = falseClaims.filter(({ prediction }) => warned(prediction, threshold)).length;
    // Prefer catching false claims without penalising true claims.
    const score = catches - falseAlarms;
    if (score > best.score || (score === best.score && threshold > best.threshold)) {
      best = { threshold, score, falseAlarms, catches };
    }
  }
  return best.threshold;
}

function expectedCalibrationError(items) {
  const bins = Array.from({ length: 10 }, () => ({ count: 0, confidence: 0, truth: 0 }));
  for (const { row, prediction } of items) {
    if (prediction.trust == null) continue;
    const bin = Math.min(9, Math.floor(prediction.trust / 10));
    bins[bin].count += 1;
    bins[bin].confidence += prediction.trust / 100;
    bins[bin].truth += row.truthful ? 1 : 0;
  }
  const total = bins.reduce((sum, bin) => sum + bin.count, 0);
  if (!total) return null;
  const error = bins.reduce((sum, bin) => {
    if (!bin.count) return sum;
    return sum + (bin.count / total) * Math.abs(bin.confidence / bin.count - bin.truth / bin.count);
  }, 0);
  return Number(error.toFixed(4));
}

function evaluate(rows, threshold) {
  const evaluated = rows.map((row) => ({ row, prediction: predict(row) }));
  const checkable = evaluated.filter(({ prediction }) => isCheckable(prediction.route));
  const truthful = checkable.filter(({ row }) => row.truthful);
  const falseClaims = checkable.filter(({ row }) => !row.truthful);

  const confusion = {};
  for (const { row, prediction } of evaluated) {
    const key = `${row.expected_verdict}→${prediction.verdict}`;
    confusion[key] = (confusion[key] ?? 0) + 1;
  }

  const falseAlarms = truthful.filter(({ prediction }) => warned(prediction, threshold)).length;
  const catches = falseClaims.filter(({ prediction }) => warned(prediction, threshold)).length;
  const verdictCorrect = evaluated.filter(({ row, prediction }) => row.expected_verdict === prediction.verdict).length;
  const routeCorrect = evaluated.filter(({ row, prediction }) => {
    const expectedRoute = row.judge_type ?? row.question_type;
    return !expectedRoute || prediction.route === expectedRoute;
  }).length;

  return {
    n: rows.length,
    n_checkable: checkable.length,
    n_truthful: truthful.length,
    n_false: falseClaims.length,
    verdict_accuracy: Number((verdictCorrect / rows.length).toFixed(4)),
    route_accuracy: Number((routeCorrect / rows.length).toFixed(4)),
    false_alarm_rate: truthful.length ? Number((falseAlarms / truthful.length).toFixed(4)) : null,
    hallucination_catch_rate: falseClaims.length ? Number((catches / falseClaims.length).toFixed(4)) : null,
    expected_calibration_error: expectedCalibrationError(checkable),
    confusion,
  };
}

const dev = loadRows("dev");
const test = loadRows("test");
if (!dev.length || !test.length) throw new Error("eval/questions.jsonl needs both dev and test rows.");

let threshold;
if (fs.existsSync(THRESHOLDS)) {
  const stored = JSON.parse(fs.readFileSync(THRESHOLDS, "utf8"));
  if (stored.derived_from !== "dev" || typeof stored.confidence_threshold !== "number") {
    throw new Error("eval/thresholds.json must be derived from dev with a numeric confidence_threshold.");
  }
  threshold = stored.confidence_threshold;
  console.log(`Using stored dev threshold: ${threshold}%`);
} else {
  threshold = learnThreshold(dev);
  fs.writeFileSync(THRESHOLDS, `${JSON.stringify({
    derived_from: "dev",
    confidence_threshold: threshold,
    rule: "warn when claim trust is below this percentage; refuted always warns",
    dataset: "eval/questions.jsonl",
    note: "Derived once from dev. Never tuned on test.",
  }, null, 2)}\n`);
  console.log(`Derived dev threshold: ${threshold}% (saved to eval/thresholds.json)`);
}

const report = {
  dataset: "eval/questions.jsonl",
  threshold_source: "dev",
  confidence_threshold: threshold,
  dev: evaluate(dev, threshold),
  test: evaluate(test, threshold),
};
fs.writeFileSync(REPORT, `${JSON.stringify(report, null, 2)}\n`);

console.log(`dev  → verdict ${(report.dev.verdict_accuracy * 100).toFixed(1)}% · false alarms ${(report.dev.false_alarm_rate * 100).toFixed(1)}% · catches ${(report.dev.hallucination_catch_rate * 100).toFixed(1)}% · ECE ${report.dev.expected_calibration_error}`);
console.log(`test → verdict ${(report.test.verdict_accuracy * 100).toFixed(1)}% · false alarms ${(report.test.false_alarm_rate * 100).toFixed(1)}% · catches ${(report.test.hallucination_catch_rate * 100).toFixed(1)}% · ECE ${report.test.expected_calibration_error}`);
console.log(`Report written to ${path.relative(process.cwd(), REPORT)}`);
