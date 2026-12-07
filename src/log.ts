// The audit log. One JSON object per line, appended and never rewritten.
// Each entry stores the hash of the entry before it, so changing, removing
// or reordering any entry breaks every hash after it.

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export type LogEntry = {
  seq: number; // position in the log, starting at 0
  time: string; // ISO timestamp
  runId: string;
  type: string; // case, task_start, call, call_not_run, result, task_end or judged
  data: Record<string, unknown>;
  prev: string; // hash of the previous entry, "" for the first
  hash: string; // hash of everything above
};

export class AuditLog {
  #path: string;
  #now: () => Date;
  #nextSeq = 0;
  #head = "";

  // Opening a log that already exists continues its chain.
  constructor(path: string, now: () => Date = () => new Date()) {
    this.#path = path;
    this.#now = now;
    const last = readLog(path).at(-1);
    if (last) {
      this.#nextSeq = last.seq + 1;
      this.#head = last.hash;
    }
  }

  // The hash of the newest entry. Store it somewhere else to detect a log cut short.
  get head(): string {
    return this.#head;
  }

  append(runId: string, type: string, data: Record<string, unknown>): LogEntry {
    const body = { seq: this.#nextSeq, time: this.#now().toISOString(), runId, type, data, prev: this.#head };
    const entry: LogEntry = { ...body, hash: hashOf(body) };
    appendFileSync(this.#path, JSON.stringify(entry) + "\n");
    this.#nextSeq += 1;
    this.#head = entry.hash;
    return entry;
  }
}

export function readLog(path: string): LogEntry[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as LogEntry);
}

// The newest log in a directory. File names start with a timestamp, so the last name is the newest.
export function findNewestLog(dir: string): string | null {
  if (!existsSync(dir)) return null;
  const newest = readdirSync(dir).filter((name) => name.endsWith(".log.jsonl")).sort().at(-1);
  return newest ? join(dir, newest) : null;
}

type VerifyResult = { ok: true; count: number } | { ok: false; index: number; reason: string };

// Recompute every hash and check every link. Reports the first entry that is wrong.
// The chain alone cannot see entries cut off the end; pass the head hash you
// saved elsewhere (the bench stores it in the results file) to catch that too.
export function verifyChain(entries: LogEntry[], expectedHead?: string): VerifyResult {
  let prev = "";
  for (const [index, entry] of entries.entries()) {
    if (entry.seq !== index) {
      return { ok: false, index, reason: `entry ${index} has sequence number ${entry.seq}: an entry is missing or out of order` };
    }
    if (entry.prev !== prev) {
      return { ok: false, index, reason: `entry ${index} does not point at the hash of the entry before it` };
    }
    const { hash, ...body } = entry;
    if (hash !== hashOf(body)) {
      return { ok: false, index, reason: `entry ${index} was changed: its contents no longer match its hash` };
    }
    prev = hash;
  }
  if (expectedHead !== undefined && prev !== expectedHead) {
    return { ok: false, index: entries.length, reason: "the last entry does not match the saved head hash: the log was cut short or replaced" };
  }
  return { ok: true, count: entries.length };
}

// The hash is taken over the entry as JSON will write it (so a value that JSON
// changes on the way to disk, like a Date, hashes the same before and after).
function hashOf(body: Omit<LogEntry, "hash">): string {
  const asWritten: unknown = JSON.parse(JSON.stringify(body));
  return createHash("sha256").update(canonical(asWritten)).digest("hex");
}

// JSON with object keys sorted, so the same data always gives the same text.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const fields = Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`);
    return `{${fields.join(",")}}`;
  }
  return JSON.stringify(value);
}
