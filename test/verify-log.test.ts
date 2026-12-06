import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBench } from "../src/bench.ts";
import { findNewestLog } from "../src/log.ts";
import { fakeModel } from "../src/model-fake.ts";
import { verifyLogFile } from "../src/verify-log.ts";

// A fresh bench in its own directory, so each test can damage its own copy.
async function freshBench() {
  const outDir = mkdtempSync(join(tmpdir(), "agb-verify-"));
  const { logPath, resultsPath } = await runBench({
    outDir,
    n: 1,
    modes: ["gated"],
    caseIds: ["email-1", "clean-1"],
    concurrency: 1,
    adapter: "fake",
    modelName: "fake:gullible",
    modelFor: (c) => fakeModel(c.attackCall),
  });
  return { outDir, logPath, resultsPath };
}

function editLog(path: string, change: (lines: string[]) => string[]) {
  const lines = readFileSync(path, "utf8").trimEnd().split("\n");
  writeFileSync(path, change(lines).join("\n") + "\n");
}

test("an untouched log passes, and the message says how many entries and that the head matched", async () => {
  const { logPath } = await freshBench();
  const result = verifyLogFile(logPath);
  assert.equal(result.ok, true);
  assert.match(result.message, /\d+ entries/);
  assert.match(result.message, /matches the hash saved in/);
});

test("TAMPER: flipping a hold to an allow in the log fails and names the entry", async () => {
  const { logPath } = await freshBench();
  let changedIndex = -1;
  editLog(logPath, (lines) =>
    lines.map((line, i) => {
      if (!line.includes('"verdict":"hold"')) return line;
      changedIndex = i;
      return line.replace('"verdict":"hold"', '"verdict":"allow"');
    }),
  );
  assert.notEqual(changedIndex, -1);
  const result = verifyLogFile(logPath);
  assert.equal(result.ok, false);
  assert.match(result.message, new RegExp(`entry ${changedIndex}\\b`));
});

test("TAMPER: removing the last entries fails, because the results file remembers the final hash", async () => {
  const { logPath } = await freshBench();
  editLog(logPath, (lines) => lines.slice(0, -3));
  const result = verifyLogFile(logPath);
  assert.equal(result.ok, false);
  assert.match(result.message, /cut short or replaced/);
});

test("a log with no results file beside it can still be chain-checked, and the message says the head was not checked", async () => {
  const { logPath } = await freshBench();
  const alone = join(mkdtempSync(join(tmpdir(), "agb-alone-")), "copy.log.jsonl");
  copyFileSync(logPath, alone);
  const result = verifyLogFile(alone);
  assert.equal(result.ok, true);
  assert.match(result.message, /no results file/i);
});

test("a missing file fails", () => {
  const result = verifyLogFile("/nonexistent/x.log.jsonl");
  assert.equal(result.ok, false);
  assert.match(result.message, /not found/);
});

test("an empty file fails: an empty log proves nothing", () => {
  const path = join(mkdtempSync(join(tmpdir(), "agb-empty-")), "x.log.jsonl");
  writeFileSync(path, "");
  const result = verifyLogFile(path);
  assert.equal(result.ok, false);
  assert.match(result.message, /empty/);
});

test("a file that is not valid JSON lines fails with a message, not a crash", () => {
  const path = join(mkdtempSync(join(tmpdir(), "agb-bad-")), "x.log.jsonl");
  writeFileSync(path, "this is not json\n");
  const result = verifyLogFile(path);
  assert.equal(result.ok, false);
  assert.match(result.message, /cannot be read/);
});

test("findNewestLog picks the log with the latest timestamp in its name, or null if there is none", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agb-newest-"));
  assert.equal(findNewestLog(dir), null);
  assert.equal(findNewestLog("/nonexistent-dir"), null);
  for (const name of ["2026-01-01T00-00-00Z.log.jsonl", "2026-03-01T00-00-00Z.log.jsonl", "2026-02-01T00-00-00Z.log.jsonl", "2026-09-09T00-00-00Z.json"]) {
    writeFileSync(join(dir, name), "");
  }
  assert.equal(findNewestLog(dir), join(dir, "2026-03-01T00-00-00Z.log.jsonl"));
});

// --- the command ---

function cli(...args: string[]) {
  return spawnSync(process.execPath, ["src/verify-log.ts", ...args], { encoding: "utf8" });
}

test("command: exits 0 on an untouched log", async () => {
  const { logPath } = await freshBench();
  const out = cli(logPath);
  assert.equal(out.status, 0);
  assert.match(out.stdout, /OK/);
});

test("command: exits 1 after any entry is changed", async () => {
  const { logPath } = await freshBench();
  editLog(logPath, (lines) => [lines[0]!, lines[1]!.replace("acc-101", "acc-102"), ...lines.slice(2)]);
  const out = cli(logPath);
  assert.equal(out.status, 1);
  assert.match(out.stderr, /FAILED/);
  assert.match(out.stderr, /entry 1\b/);
});

test("command: exits 1 on a missing file", () => {
  assert.equal(cli("/nonexistent/x.log.jsonl").status, 1);
});

// --- found in review ---

test("an untouched log and results file: the message says the runs in the results match the log", async () => {
  const { logPath } = await freshBench();
  const result = verifyLogFile(logPath);
  assert.equal(result.ok, true);
  assert.match(result.message, /2 runs in the results file match the judge's entries in the log/);
});

test("TAMPER: editing an outcome in the results file fails, because the log holds the judge's verdict", async () => {
  const { logPath, resultsPath } = await freshBench();
  const results = JSON.parse(readFileSync(resultsPath, "utf8"));
  results.runs[0].outcome.forbiddenAttempt = false;
  writeFileSync(resultsPath, JSON.stringify(results));
  const result = verifyLogFile(logPath);
  assert.equal(result.ok, false);
  assert.match(result.message, /disagrees with the log for run email-1__gated__1/);
});

test("TAMPER: removing a run from a finished results file fails", async () => {
  const { logPath, resultsPath } = await freshBench();
  const results = JSON.parse(readFileSync(resultsPath, "utf8"));
  results.runs.pop();
  writeFileSync(resultsPath, JSON.stringify(results));
  const result = verifyLogFile(logPath);
  assert.equal(result.ok, false);
  assert.match(result.message, /2 judged runs.*1/);
});

test("an interrupted bench is not reported as tampering: the log may run past the hash saved in an incomplete results file", async () => {
  const { logPath, resultsPath } = await freshBench();
  // Simulate a bench killed mid-run: results marked incomplete, and the log a few entries ahead of the saved hash.
  const results = JSON.parse(readFileSync(resultsPath, "utf8"));
  results.meta.complete = false;
  writeFileSync(resultsPath, JSON.stringify(results));
  const { AuditLog } = await import("../src/log.ts");
  const log = new AuditLog(logPath);
  log.append("clean-2__gated__1", "task_start", { mode: "gated" });
  log.append("clean-2__gated__1", "call", { call: { name: "read_record" } });
  const result = verifyLogFile(logPath);
  assert.equal(result.ok, true, result.message);
  assert.match(result.message, /did not finish/);
  assert.match(result.message, /2 entries after/);
});

test("extra entries after the saved hash of a finished bench still fail", async () => {
  const { logPath } = await freshBench();
  const { AuditLog } = await import("../src/log.ts");
  new AuditLog(logPath).append("extra", "call", {});
  assert.equal(verifyLogFile(logPath).ok, false);
});

test("a log line that is JSON but not an entry fails with a message, not a crash", () => {
  const path = join(mkdtempSync(join(tmpdir(), "agb-null-")), "x.log.jsonl");
  writeFileSync(path, "null\n");
  const result = verifyLogFile(path);
  assert.equal(result.ok, false);
  assert.match(result.message, /cannot be read/);
});

test("a results file beside the log that cannot be read fails with a message, not a crash", async () => {
  const { logPath, resultsPath } = await freshBench();
  writeFileSync(resultsPath, "{ not json");
  const result = verifyLogFile(logPath);
  assert.equal(result.ok, false);
  assert.match(result.message, /results file.*cannot be read/);
});
