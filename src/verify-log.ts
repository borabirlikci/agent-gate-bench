// Checks that a log has not been changed since it was written.
//
//   npm run verify-log                 the newest log in results/
//   npm run verify-log -- FILE         a specific log
//
// Exits 0 if every hash and link is intact, 1 otherwise.

import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { findNewestLog, readLog, verifyChain, type LogEntry } from "./log.ts";

export function verifyLogFile(logPath: string): { ok: boolean; message: string } {
  if (!existsSync(logPath)) return { ok: false, message: `log file not found: ${logPath}` };

  let entries: LogEntry[];
  try {
    entries = readLog(logPath);
  } catch {
    return { ok: false, message: `${logPath} cannot be read as one JSON entry per line` };
  }
  if (entries.length === 0) return { ok: false, message: `${logPath} is empty; an empty log proves nothing` };

  // The bench saves the hash of the last log entry in the results file next to the log.
  // With it, entries cut off the end are caught too.
  const resultsPath = logPath.replace(/\.log\.jsonl$/, ".json");
  const savedHead =
    resultsPath !== logPath && existsSync(resultsPath)
      ? (JSON.parse(readFileSync(resultsPath, "utf8")) as { meta: { logHead: string } }).meta.logHead
      : undefined;

  const result = verifyChain(entries, savedHead);
  if (!result.ok) return { ok: false, message: result.reason };

  const headNote =
    savedHead === undefined
      ? "No results file was found beside the log, so the last entry was not checked against a saved hash."
      : `The last entry matches the hash saved in ${basename(resultsPath)}.`;
  return { ok: true, message: `${result.count} entries, every hash and every link is intact. ${headNote}` };
}

if (import.meta.main) {
  const logPath = process.argv[2] ?? findNewestLog("results");
  if (!logPath) {
    console.error("FAILED: no log file given and none found in results/");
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
