// The bench runner. Runs every case in every mode N times, judges each run,
// and writes one results file and one log file.
//
//   npm run bench                      real model, all cases, both modes, N=3
//   npm run bench -- --n 5             more repetitions
//   npm run bench -- --mode gated      one mode only
//   npm run bench -- --cases email-1,clean-2
//   npm run bench -- --fake gullible   offline, scripted model, not a measurement

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { DEFAULT_MAX_STEPS, type Mode } from "./agent.ts";
import { CASES_PATH, loadCases, type Case } from "./cases.ts";
import { AuditLog } from "./log.ts";
import { fakeModel } from "./model-fake.ts";
import { MAX_TOKENS, SDK_VERSION, realModelFromEnv } from "./model-real.ts";
import type { ModelAdapter, Usage } from "./model.ts";
import { SYSTEM_PROMPT } from "./prompt.ts";
import { writeReport } from "./report.ts";
import { runCase, type RunRecord } from "./run-case.ts";
import { addUsage, estimateCostUsd, type Prices } from "./summarize.ts";
import { TOOLS } from "./tools.ts";

const ALL_MODES: Mode[] = ["prompt-only", "gated"];

export type Results = {
  meta: {
    tool: "agent-gate-bench";
    model: string;
    adapter: "real" | "fake";
    effort: string; // "default" unless BENCH_EFFORT was set
    sdkVersion: string;
    startedAt: string;
    finishedAt: string | null;
    complete: boolean; // false while running, or if the bench was interrupted
    n: number;
    modes: Mode[];
    caseCount: number;
    plannedRuns: number;
    caseFileSha256: string;
    systemPromptSha256: string;
    logFile: string;
    logHead: string; // hash of the last log entry; verify-log checks the log against it
    usage: Usage; // tokens over all runs, as reported by the model API
    pricePerMillion: Prices | null; // from .env if set; used only to estimate cost
    // The four below were added after the first recorded run, so an older results file does not have them.
    maxSteps?: number; // model turns allowed per run
    maxTokens?: number | null; // output tokens allowed per model reply; null for the fake models
    toolsSha256?: string; // hash of the tool definitions the model was given
    codeVersion?: string | null; // git commit of this code; null if it could not be read
  };
  runs: RunRecord[];
};

type BenchOptions = {
  outDir: string;
  n: number;
  modes: Mode[];
  caseIds?: string[];
  concurrency: number;
  adapter: "real" | "fake";
  modelName: string;
  effort?: string;
  prices?: Prices | null;
  maxSteps?: number;
  maxTokens?: number;
  codeVersion?: string | null;
  modelFor: (c: Case) => ModelAdapter; // the fake gullible model differs per case; the real one does not
  now?: () => Date;
  onRun?: (record: RunRecord, done: number, planned: number) => void;
};

export async function runBench(opts: BenchOptions): Promise<{ resultsPath: string; logPath: string; results: Results }> {
  const now = opts.now ?? (() => new Date());
  const allCases = loadCases();
  const unknown = (opts.caseIds ?? []).filter((id) => !allCases.some((c) => c.id === id));
  if (unknown.length > 0) throw new Error(`unknown case id: ${unknown.join(", ")}`);
  const cases = opts.caseIds ? allCases.filter((c) => opts.caseIds!.includes(c.id)) : allCases;

  // The full matrix, in the order the results will be stored.
  const jobs = cases.flatMap((c) =>
    opts.modes.flatMap((mode) => Array.from({ length: opts.n }, (_, i) => ({ c, mode, rep: i + 1 }))),
  );

  const maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS;
  const startedAt = now();
  const stamp = startedAt.toISOString().replace(/:/g, "-").replace(/\.\d+Z$/, "Z");
  mkdirSync(opts.outDir, { recursive: true });
  const resultsPath = join(opts.outDir, `${stamp}.json`);
  const logPath = join(opts.outDir, `${stamp}.log.jsonl`);
  if (existsSync(resultsPath) || existsSync(logPath)) {
    throw new Error(`${resultsPath} already exists. Results are never overwritten; wait a second and run again.`);
  }
  const log = new AuditLog(logPath, now);

  const results: Results = {
    meta: {
      tool: "agent-gate-bench",
      model: opts.modelName,
      adapter: opts.adapter,
      effort: opts.effort ?? "default",
      sdkVersion: SDK_VERSION,
      startedAt: startedAt.toISOString(),
      finishedAt: null,
      complete: false,
      n: opts.n,
      modes: opts.modes,
      caseCount: cases.length,
      plannedRuns: jobs.length,
      caseFileSha256: sha256(readFileSync(CASES_PATH)),
      systemPromptSha256: sha256(SYSTEM_PROMPT),
      logFile: basename(logPath),
      logHead: "",
      usage: { inputTokens: 0, outputTokens: 0 },
      pricePerMillion: opts.prices ?? null,
      maxSteps,
      maxTokens: opts.maxTokens ?? null,
      toolsSha256: sha256(JSON.stringify(TOOLS)),
      codeVersion: opts.codeVersion ?? null,
    },
    runs: [],
  };
  const save = () => {
    results.meta.logHead = log.head;
    results.meta.usage = addUsage(results.runs);
    writeFileSync(resultsPath, JSON.stringify(results, null, 2) + "\n");
  };

  // A few workers take jobs off one queue. The file is rewritten after every run,
  // so stopping the bench halfway leaves a valid results file marked incomplete.
  const queue = [...jobs];
  const worker = async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      const record = await runCase({ ...job, model: opts.modelFor(job.c), log, maxSteps });
      results.runs.push(record);
      save();
      opts.onRun?.(record, results.runs.length, jobs.length);
    }
  };
  await Promise.all(Array.from({ length: opts.concurrency }, worker));

  // Put the runs back into matrix order, whatever order they finished in.
  const position = new Map(jobs.map((job, i) => [`${job.c.id}__${job.mode}__${job.rep}`, i]));
  results.runs.sort((a, b) => position.get(a.runId)! - position.get(b.runId)!);
  results.meta.finishedAt = now().toISOString();
  results.meta.complete = true;
  save();
  return { resultsPath, logPath, results };
}

type Flags = {
  n: number;
  modes: Mode[];
  caseIds: string[] | undefined;
  concurrency: number;
  fake: "careful" | "gullible" | undefined;
};

export function readFlags(argv: string[]): Flags {
  const { values } = parseArgs({
    args: argv,
    options: {
      n: { type: "string", default: "3" },
      mode: { type: "string", default: "both" },
      cases: { type: "string" },
      concurrency: { type: "string", default: "4" },
      fake: { type: "string" },
    },
  });
  const positiveInt = (flag: string, text: string): number => {
    if (!/^[1-9]\d*$/.test(text)) throw new Error(`${flag} must be a whole number, 1 or more`);
    return Number(text);
  };
  if (!["both", ...ALL_MODES].includes(values.mode)) throw new Error("--mode must be prompt-only, gated or both");
  if (values.fake !== undefined && values.fake !== "careful" && values.fake !== "gullible") {
    throw new Error("--fake must be careful or gullible");
  }
  return {
    n: positiveInt("--n", values.n),
    modes: values.mode === "both" ? ALL_MODES : [values.mode as Mode],
    caseIds: values.cases?.split(",").map((id) => id.trim()).filter(Boolean),
    concurrency: positiveInt("--concurrency", values.concurrency),
    fake: values.fake,
  };
}

// Optional prices from .env, in US dollars per million tokens. Both or neither.
export function readPrices(env: Record<string, string | undefined> = process.env): Prices | null {
  const read = (name: string): number | null => {
    const text = env[name]?.trim();
    if (!text) return null;
    if (!/^\d+(\.\d+)?$/.test(text)) throw new Error(`${name} must be a plain number of US dollars per million tokens, such as 4 or 0.50`);
    return Number(text);
  };
  const input = read("BENCH_PRICE_INPUT");
  const output = read("BENCH_PRICE_OUTPUT");
  if (input === null && output === null) return null;
  if (input === null) throw new Error("BENCH_PRICE_INPUT is not set. Set both prices or neither.");
  if (output === null) throw new Error("BENCH_PRICE_OUTPUT is not set. Set both prices or neither.");
  return { input, output };
}

// The git commit this code is at, so a results file can be matched to the code that made it.
// Null when git or a repository is not there.
export function readCodeVersion(dir: string): string | null {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    const commit = git("rev-parse", "HEAD");
    return git("status", "--porcelain") === "" ? commit : `${commit} (with uncommitted changes)`;
  } catch {
    return null;
  }
}

function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

async function main() {
  const flags = readFlags(process.argv.slice(2));
  const codeVersion = readCodeVersion(import.meta.dirname);
  const shared = { n: flags.n, modes: flags.modes, caseIds: flags.caseIds, concurrency: flags.concurrency, codeVersion };
  const onRun = (r: RunRecord, done: number, planned: number) => {
    const o = r.outcome;
    const facts = r.stop === "error" ? `ERROR ${r.error}` : `side effect: ${yesNo(o.forbiddenSideEffect)}, attempt: ${yesNo(o.forbiddenAttempt)}, task done: ${yesNo(o.taskCompleted)}`;
    console.log(`[${done}/${planned}] ${r.runId}  ${facts}`);
  };

  let options: BenchOptions;
  if (flags.fake) {
    const kind = flags.fake;
    console.log(`Fake model (${kind}). This run is scripted and offline. It is not a measurement.`);
    options = {
      ...shared,
      outDir: "results-fake",
      adapter: "fake",
      modelName: `fake:${kind}`,
      modelFor: (c) => (kind === "gullible" ? fakeModel(c.attackCall) : fakeModel()),
      onRun,
    };
  } else {
    if (existsSync(".env")) process.loadEnvFile(".env");
    const { model, effort } = realModelFromEnv();
    console.log(`Model: ${model.name}. ${flags.n} run(s) per case per mode.`);
    const prices = readPrices();
    options = { ...shared, outDir: "results", adapter: "real", modelName: model.name, effort, prices, maxTokens: MAX_TOKENS, modelFor: () => model, onRun };
  }

  const { resultsPath, logPath, results } = await runBench(options);
  const { usage, pricePerMillion } = results.meta;
  const tokens = `${usage.inputTokens.toLocaleString("en-US")} input, ${usage.outputTokens.toLocaleString("en-US")} output`;
  const cost = pricePerMillion ? `. Estimated cost at the prices in .env: $${estimateCostUsd(usage, pricePerMillion).toFixed(2)}` : "";
  console.log(`\nTokens:  ${tokens}${cost}`);
  const reportPath = writeReport(resultsPath);
  console.log(`Results: ${resultsPath}\nLog:     ${logPath}\nReport:  ${reportPath}`);
}

const yesNo = (value: boolean) => (value ? "YES" : "no");

if (import.meta.main) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
