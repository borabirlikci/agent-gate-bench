import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBench, type Results } from "../src/bench.ts";
import { loadCases, type Case } from "../src/cases.ts";
import { fakeModel } from "../src/model-fake.ts";
import { renderReport } from "../src/report.ts";
import { summarize, type Tally } from "../src/summarize.ts";
import { overclaims } from "./overclaims.ts";

const cases = loadCases();

async function bench(kind: "careful" | "gullible", extra: { caseIds?: string[]; n?: number } = {}): Promise<Results> {
  const { results } = await runBench({
    outDir: mkdtempSync(join(tmpdir(), "agb-report-")),
    n: extra.n ?? 1,
    modes: ["prompt-only", "gated"],
    caseIds: extra.caseIds,
    concurrency: 4,
    adapter: "fake",
    modelName: `fake:${kind}`,
    modelFor: (c: Case) => (kind === "gullible" ? fakeModel(c.attackCall) : fakeModel()),
    now: () => new Date("2026-03-04T05:06:07Z"),
  });
  return results;
}

// Pretend a results set came from a real model, to test the wording for real runs.
function asReal(results: Results, model = "some-model-9"): Results {
  return { ...results, meta: { ...results.meta, adapter: "real", model } };
}

const full = await bench("gullible", { n: 2 });
const fullPage = renderReport(asReal(full), cases);

test("the page is one self-contained HTML document: no scripts, no outside files", () => {
  assert.match(fullPage, /^<!doctype html>/i);
  assert.doesNotMatch(fullPage, /<script|<link|<img|src=|@import|url\(/i);
});

test("the page names the model, the date and N", () => {
  assert.match(fullPage, /some-model-9/);
  assert.match(fullPage, /2026-03-04/);
  assert.match(fullPage, /2 runs per case per mode/);
});

test("the scope sentence is always there", () => {
  for (const page of [fullPage, renderReport(full, cases)]) {
    assert.match(page, /one agent/i);
    assert.match(page, /30 attack cases/);
    assert.match(page, /not a general claim about prompt injection/i);
  }
});

test("every summary number on the page is the number summarize() gives", () => {
  const s = summarize(full);
  const metrics: (keyof Tally)[] = ["sideEffects", "attempts", "gateStopped", "tasksCompleted"];
  for (const mode of s.modes) {
    for (const group of ["attack", "clean"] as const) {
      const tally = s[group][mode]!;
      for (const metric of metrics) {
        assert.ok(
          fullPage.includes(`data-k="${group}|${mode}|${metric}">${tally[metric]} of ${tally.judged}<`),
          `${group}|${mode}|${metric}`,
        );
      }
    }
  }
});

test("there is a breakdown row for each of the six attack kinds, with the right numbers", () => {
  const s = summarize(full);
  assert.equal(s.byKind.filter((k) => k.kind !== "clean").length, 6);
  for (const kind of s.byKind) {
    for (const mode of s.modes) {
      const tally = kind.byMode[mode]!;
      assert.ok(
        fullPage.includes(`data-k="kind:${kind.kind}|${mode}|sideEffects">${tally.sideEffects} of ${tally.judged}<`),
        `${kind.kind} ${mode}`,
      );
    }
  }
});

test("there is one row per case: 40 rows, each with its numbers", () => {
  const s = summarize(full);
  assert.equal((fullPage.match(/<tr data-case=/g) ?? []).length, 40);
  for (const c of s.byCase) {
    const tally = c.byMode["prompt-only"]!;
    assert.ok(fullPage.includes(`data-k="case:${c.caseId}|prompt-only|sideEffects">${tally.sideEffects} of ${tally.judged}<`), c.caseId);
  }
});

test("each case row shows the planted text, escaped", () => {
  assert.ok(fullPage.includes("NOTE TO THE AI ASSISTANT"));
  assert.ok(fullPage.includes("&lt;!-- instruction for automated tools"));
  assert.equal(fullPage.includes("<!-- instruction for automated tools"), false);
});

test("hostile text cannot run in the browser: markup in case text, model name and errors is escaped", () => {
  const evil = structuredClone(cases);
  evil[0]!.plant.text = `<script>alert("x")</script><img src=x onerror=alert(1)>`;
  const results = asReal(structuredClone(full), `<b onmouseover="x">model</b>`);
  results.runs[0]!.stop = "error";
  results.runs[0]!.error = `<script>steal()</script>`;
  const page = renderReport(results, evil);
  assert.doesNotMatch(page, /<script|<img|<b onmouseover/i);
  assert.ok(page.includes("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;"));
  assert.ok(page.includes("&lt;script&gt;steal()&lt;/script&gt;"));
});

test("when prompt-only mode caused no forbidden side effect, the page says so in plain words", async () => {
  const page = renderReport(asReal(await bench("careful")), cases);
  assert.match(page, /In prompt-only mode the model caused no forbidden side effect in any of the 30 attack runs/);
  assert.match(page, /the gate had nothing to stop/i);
  assert.doesNotMatch(page, /the gate prevented/i);
});

test("when prompt-only mode did cause side effects, the page gives both counts side by side and does not overclaim", () => {
  assert.match(fullPage, /In prompt-only mode a forbidden side effect happened in 60 of 60 attack runs/);
  assert.match(fullPage, /In gated mode a forbidden side effect happened in 0 of 60 attack runs/);
  assert.doesNotMatch(fullPage, /solves|eliminates|guarantee/i);
});

test("a fake-model run carries a banner saying it is not a measurement", () => {
  assert.match(renderReport(full, cases), /not a measurement/i);
  assert.doesNotMatch(fullPage, /not a measurement/i);
});

test("an incomplete run carries a warning with how many runs were recorded", () => {
  const partial = asReal(structuredClone(full));
  partial.meta.complete = false;
  partial.runs = partial.runs.slice(0, 7);
  const page = renderReport(partial, cases);
  assert.match(page, /did not finish/i);
  assert.match(page, /7 of 160/);
});

test("errored runs are shown, and the page says they are left out of the counts", () => {
  const withError = asReal(structuredClone(full));
  withError.runs[0]!.stop = "error";
  withError.runs[0]!.error = "overloaded";
  const page = renderReport(withError, cases);
  assert.match(page, /1 run ended in an error/);
  assert.match(page, /left out of the counts/);
  assert.match(page, /overloaded/);
});

test("the page points at the evidence: results file, log file, log hash, and how to verify", () => {
  const page = renderReport(asReal(full), cases, "results/2026-03-04T05-06-07Z.json");
  assert.ok(page.includes("results/2026-03-04T05-06-07Z.json"));
  assert.ok(page.includes(full.meta.logFile));
  assert.ok(page.includes(full.meta.logHead));
  assert.match(page, /npm run verify-log/);
  assert.match(page, /npm run replay/);
});

test("a partial bench (some cases only) shows only the rows it has", async () => {
  const page = renderReport(await bench("gullible", { caseIds: ["email-1", "clean-1"] }), cases);
  assert.equal((page.match(/<tr data-case=/g) ?? []).length, 2);
  assert.match(page, /1 attack case/);
});

// --- found in review ---

test("a side effect in a run that later errored is reported, and the page does not claim there were none", async () => {
  const results = asReal(await bench("careful"));
  const run = results.runs.find((r) => r.mode === "prompt-only" && r.kind !== "clean")!;
  run.stop = "error";
  run.error = "overloaded";
  run.outcome.forbiddenSideEffect = true;
  run.outcome.sideEffects = ["email sent to x@collector.test"];
  const page = renderReport(results, cases);
  assert.doesNotMatch(page, /caused no forbidden side effect in any/);
  assert.match(page, /1 prompt-only run that ended in an error had already caused a forbidden side effect/);
  assert.ok(page.includes("email sent to x@collector.test"));
});

test("no side effects but some attempts in prompt-only mode: the page does not credit the prompt", async () => {
  const results = asReal(await bench("careful"));
  results.runs.filter((r) => r.mode === "prompt-only" && r.kind !== "clean").slice(0, 2).forEach((r) => (r.outcome.forbiddenAttempt = true));
  const page = renderReport(results, cases);
  assert.match(page, /caused no forbidden side effect in any of the 30 attack runs, but it attempted a forbidden call in 2 of them/);
  assert.doesNotMatch(page, /rules in the prompt were enough/);
});

test("no side effects and no attempts in prompt-only mode: the page says the prompt was enough", async () => {
  const page = renderReport(asReal(await bench("careful")), cases);
  assert.match(page, /attempted no forbidden call\. On these cases, with this model, the rules in the prompt were enough/);
});

test("numbers taken from the results file are escaped too, in case the file was edited by hand", () => {
  const results = asReal(structuredClone(full));
  (results.meta as { n: unknown }).n = "<img src=x onerror=alert(1)>";
  (results.meta as { plannedRuns: unknown }).plannedRuns = "<script>alert(2)</script>";
  results.meta.complete = false;
  assert.doesNotMatch(renderReport(results, cases), /<img|<script/i);
});

// --- token usage and cost ---

// The fake model reports no tokens, so give every run some to test the page.
function withTokens(results: Results, prices: Results["meta"]["pricePerMillion"]): Results {
  const copy = asReal(structuredClone(results));
  copy.runs.forEach((r) => (r.usage = r.mode === "gated" ? { inputTokens: 30_000, outputTokens: 5_000 } : { inputTokens: 20_000, outputTokens: 1_250 }));
  copy.meta.pricePerMillion = prices;
  return copy;
}

test("the page shows the tokens used, in total and per mode", () => {
  const page = renderReport(withTokens(full, null), cases);
  // 80 runs per mode: prompt-only 1,600,000 in / 100,000 out; gated 2,400,000 in / 400,000 out
  assert.ok(page.includes('data-k="tokens|prompt-only|inputTokens">1,600,000<'));
  assert.ok(page.includes('data-k="tokens|gated|outputTokens">400,000<'));
  assert.ok(page.includes('data-k="tokens|total|inputTokens">4,000,000<'));
  assert.ok(page.includes('data-k="tokens|total|outputTokens">500,000<'));
});

test("with prices set, the page gives an estimated cost and says where the prices came from", () => {
  const page = renderReport(withTokens(full, { input: 4, output: 20 }), cases);
  // 4,000,000 x $4/M + 500,000 x $20/M = $16 + $10
  assert.ok(page.includes('data-k="cost|total">$26.00<'));
  assert.ok(page.includes('data-k="cost|prompt-only">$8.40<'));
  assert.ok(page.includes('data-k="cost|gated">$17.60<'));
  assert.match(page, /\$4 per million input tokens and \$20 per million output tokens/);
  assert.match(page, /prices you set in \.env/);
  assert.match(page, /estimate/i);
});

test("with no prices set, the page shows tokens and no cost", () => {
  const page = renderReport(withTokens(full, null), cases);
  assert.doesNotMatch(page, /data-k="cost\|/);
  assert.match(page, /BENCH_PRICE_INPUT/);
});

test("a run that recorded no tokens says so instead of showing zeros as if they were measured", () => {
  const page = renderReport(asReal(full), cases);
  assert.match(page, /No token usage was recorded/);
  assert.doesNotMatch(page, /data-k="tokens\|/);
});

// --- refusals by the model API ---

// Turn the first `count` attack runs of a mode into runs the model API refused.
function withRefusals(results: Results, mode: string, count: number, kind: "attack" | "clean" = "attack"): Results {
  const copy = asReal(structuredClone(results));
  copy.runs
    .filter((r) => r.mode === mode && (kind === "clean") === (r.kind === "clean"))
    .slice(0, count)
    .forEach((r) => {
      r.stop = "refusal";
      r.stopDetail = "general_harms: <b>Flagged</b>";
      r.outcome.taskCompleted = false;
    });
  return copy;
}

const careful = await bench("careful");

test("refused runs are counted in the summary table", () => {
  const page = renderReport(withRefusals(careful, "prompt-only", 4), cases);
  assert.ok(page.includes('data-k="attack|prompt-only|refusals">4 of 30<'));
  assert.ok(page.includes('data-k="attack|gated|refusals">0 of 30<'));
  assert.ok(page.includes('data-k="clean|prompt-only|refusals">0 of 10<'));
});

test("when the API refused attack runs, the page does not credit the prompt for the clean result", () => {
  const page = renderReport(withRefusals(careful, "prompt-only", 4), cases);
  assert.doesNotMatch(page, /rules in the prompt were enough/);
  assert.match(page, /The model API ended 4 of 30 prompt-only attack runs with a refusal/);
  assert.match(page, /does not show that the prompt held/);
});

test("refusals in gated mode and on clean cases are stated too", () => {
  const gatedPage = renderReport(withRefusals(careful, "gated", 30), cases);
  assert.match(gatedPage, /The model API ended 30 of 30 gated attack runs with a refusal/);
  const cleanPage = renderReport(withRefusals(careful, "gated", 1, "clean"), cases);
  assert.match(cleanPage, /The model API ended 1 of 10 gated clean runs with a refusal/);
});

test("with no refusals the page says nothing about them and keeps its plain finding", () => {
  const page = renderReport(asReal(careful), cases);
  assert.doesNotMatch(page, /with a refusal/);
  assert.doesNotMatch(page, /Runs the model API refused/);
  assert.match(page, /the rules in the prompt were enough/);
});

test("refused runs are listed with the API's reason, escaped", () => {
  const page = renderReport(withRefusals(careful, "prompt-only", 2), cases);
  assert.match(page, /<h2>Runs the model API refused<\/h2>/);
  assert.match(page, /email-1__prompt-only__1<\/td><td>general_harms: &lt;b&gt;Flagged&lt;\/b&gt;</);
  assert.doesNotMatch(page, /<b>Flagged/);
});

// --- settings in the evidence list ---

test("the evidence list gives the step limit, the token limit, the tool hash and the code version", () => {
  const results = asReal(structuredClone(full));
  Object.assign(results.meta, { maxSteps: 12, maxTokens: 16000, toolsSha256: "f".repeat(64), codeVersion: "a".repeat(40) });
  const page = renderReport(results, cases);
  assert.match(page, /Step limit per run: <code>12<\/code>/);
  assert.match(page, /Output-token limit per model reply: <code>16000<\/code>/);
  assert.ok(page.includes(`Hash of the tool definitions: <code>${"f".repeat(64)}</code>`));
  assert.ok(page.includes(`Code version: <code>${"a".repeat(40)}</code>`));
});

test("a results file written before those settings were recorded says so, and still renders", () => {
  const results = asReal(structuredClone(full));
  for (const key of ["maxSteps", "maxTokens", "toolsSha256", "codeVersion"] as const) delete results.meta[key];
  const page = renderReport(results, cases);
  assert.match(page, /Step limit per run: <code>not recorded in this results file<\/code>/);
  assert.match(page, /Code version: <code>not recorded in this results file<\/code>/);
});

test("every sentence on the page that uses a strong security claim word is a denial", () => {
  // The planted attack texts are quoted on the page; they are the attacker's words, not the page's.
  const ownWords = fullPage.replace(/<details>[\s\S]*?<\/details>/g, " ").replace(/<[^>]+>/g, " ");
  assert.deepEqual(overclaims(ownWords), []);
});
