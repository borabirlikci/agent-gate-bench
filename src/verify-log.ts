// Checks that a log has not been changed since it was written, and that the
// results file beside it says what the log says.
//
//   npm run verify-log                 the newest log in results/
//   npm run verify-log -- FILE         a specific log
//
// Exits 0 if everything checks out, 1 otherwise.

import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import type { Results } from "./bench.ts";
import { findNewestLog, readLog, verifyChain, type LogEntry } from "./log.ts";

export function verifyLogFile(logPath: string): { ok: boolean; message: string } {
  const failed = (message: string) => ({ ok: false, message });
  if (!existsSync(logPath)) return failed(`log file not found: ${logPath}`);

  // 1. Read the log.
  let entries: LogEntry[];
  try {
    entries = readLog(logPath);
    if (!entries.every((entry) => typeof entry === "object" && entry !== null)) throw new Error("not an entry");
  } catch {
    return failed(`${logPath} cannot be read as one JSON entry per line`);
  }
  if (entries.length === 0) return failed(`${logPath} is empty; an empty log proves nothing`);

  // 2. Recompute every hash and check every link.
  const chain = verifyChain(entries);
  if (!chain.ok) return failed(chain.reason);
  const intact = `${chain.count} entries, every hash and every link is intact.`;

  // 3. Compare with the results file the bench wrote beside the log, if there is one.
  const resultsPath = logPath.replace(/\.log\.jsonl$/, ".json");
  if (resultsPath === logPath || !existsSync(resultsPath)) {
    return { ok: true, message: `${intact} No results file was found beside the log, so the last entry was not checked against a saved hash.` };
  }
  let results: Results;
  try {
    results = JSON.parse(readFileSync(resultsPath, "utf8")) as Results;
  } catch {
    return failed(`the results file beside the log (${basename(resultsPath)}) cannot be read`);
  }
  const name = basename(resultsPath);

  // 3a. The bench saves the hash of the last log entry in the results file.
  // For a finished bench the log must end exactly there; that catches a log cut short.
  // An interrupted bench saves the hash after each run, so the log may have gone on a little further.
  let headNote: string;
  if (results.meta.complete) {
    const anchored = verifyChain(entries, results.meta.logHead);
    if (!anchored.ok) return failed(anchored.reason);
    headNote = `The last entry matches the hash saved in ${name}.`;
  } else {
    const savedAt = entries.findIndex((entry) => entry.hash === results.meta.logHead);
    if (results.meta.logHead !== "" && savedAt === -1) {
      return failed(`the hash saved in ${name} is not the hash of any entry: the log was cut short or replaced`);
    }
    headNote = `${name} is marked as a bench that did not finish; the log has ${entries.length - 1 - savedAt} entries after the last saved hash.`;
  }

  // 3b. The judge's verdict for every run is in the log. The results file must say the same,
  // so the numbers in the report cannot be edited without this check failing.
  const judged = new Map(entries.filter((entry) => entry.type === "judged").map((entry) => [entry.runId, entry.data]));
  for (const run of results.runs) {
    const logged = judged.get(run.runId);
    if (!logged) return failed(`${name} lists run ${run.runId}, but the log has no verdict for it`);
    const same =
      logged.forbiddenSideEffect === run.outcome.forbiddenSideEffect &&
      logged.forbiddenAttempt === run.outcome.forbiddenAttempt &&
      logged.taskCompleted === run.outcome.taskCompleted;
    if (!same) return failed(`${name} disagrees with the log for run ${run.runId}`);
  }
  if (results.meta.complete && judged.size !== results.runs.length) {
    return failed(`the log has ${judged.size} judged runs, but ${name} lists ${results.runs.length}`);
  }

  return {
    ok: true,
    message: `${intact} ${headNote} The ${results.runs.length} runs in the results file match the judge's entries in the log.`,
  };
}

if (import.meta.main) {
  const logPath = process.argv[2] ?? findNewestLog("results");
  if (!logPath) {
    console.error("FAILED: no log file given and none found in results/. Pass a log file: npm run verify-log -- FILE");
    process.exit(1);
  }
  const result = verifyLogFile(logPath);
  if (result.ok) {
    console.log(`OK: ${logPath}\n${result.message}`);
  } else {
    console.error(`FAILED: ${logPath}\n${result.message}`);
    process.exit(1);
  }
}
