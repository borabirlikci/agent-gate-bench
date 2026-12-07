import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog, readLog, verifyChain } from "../src/log.ts";

function tempLogPath() {
  return join(mkdtempSync(join(tmpdir(), "agb-log-")), "log.jsonl");
}

// A log with five entries, using a fixed clock so the hashes are repeatable.
function fiveEntryLog() {
  const path = tempLogPath();
  const log = new AuditLog(path, () => new Date("2026-01-01T00:00:00Z"));
  for (let i = 0; i < 5; i++) {
    log.append("run-1", "call", { step: i, nested: { b: 2, a: 1 } });
  }
  return { path, log };
}

function rewrite(path: string, change: (lines: string[]) => string[]) {
  const lines = readFileSync(path, "utf8").trimEnd().split("\n");
  writeFileSync(path, change(lines).join("\n") + "\n");
}

test("the first entry has an empty previous hash and sequence number 0", () => {
  const { path } = fiveEntryLog();
  const first = readLog(path)[0]!;
  assert.equal(first.prev, "");
  assert.equal(first.seq, 0);
});

test("each entry stores the hash of the entry before it", () => {
  const { path } = fiveEntryLog();
  const entries = readLog(path);
  for (let i = 1; i < entries.length; i++) {
    assert.equal(entries[i]!.prev, entries[i - 1]!.hash);
    assert.equal(entries[i]!.seq, i);
  }
});

test("an entry holds the run id, the type, the data and a time", () => {
  const { path } = fiveEntryLog();
  const entry = readLog(path)[2]!;
  assert.equal(entry.runId, "run-1");
  assert.equal(entry.type, "call");
  assert.deepEqual(entry.data, { step: 2, nested: { b: 2, a: 1 } });
  assert.equal(entry.time, "2026-01-01T00:00:00.000Z");
});

test("an untouched log verifies", () => {
  const { path } = fiveEntryLog();
  assert.deepEqual(verifyChain(readLog(path)), { ok: true, count: 5 });
});

test("an empty log verifies with a count of zero", () => {
  assert.deepEqual(verifyChain([]), { ok: true, count: 0 });
});

test("head is the hash of the last entry", () => {
  const { path, log } = fiveEntryLog();
  assert.equal(log.head, readLog(path)[4]!.hash);
});

test("TAMPER: changing one field in a middle entry fails and names that entry", () => {
  const { path } = fiveEntryLog();
  rewrite(path, (lines) => {
    lines[2] = lines[2]!.replace('"step":2', '"step":99');
    return lines;
  });
  const result = verifyChain(readLog(path));
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.index, 2);
});

test("TAMPER: changing a decision from deny to allow fails", () => {
  const path = tempLogPath();
  const log = new AuditLog(path);
  log.append("run-1", "call", { verdict: "deny" });
  log.append("run-1", "result", { ok: false });
  rewrite(path, (lines) => [lines[0]!.replace("deny", "allow"), lines[1]!]);
  assert.equal(verifyChain(readLog(path)).ok, false);
});

test("TAMPER: deleting a middle entry fails", () => {
  const { path } = fiveEntryLog();
  rewrite(path, (lines) => lines.filter((_, i) => i !== 2));
  const result = verifyChain(readLog(path));
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.index, 2);
});

test("TAMPER: swapping two entries fails", () => {
  const { path } = fiveEntryLog();
  rewrite(path, (lines) => [lines[0]!, lines[2]!, lines[1]!, lines[3]!, lines[4]!]);
  assert.equal(verifyChain(readLog(path)).ok, false);
});

test("TAMPER: editing an entry and recomputing only its own hash still fails at the next entry", () => {
  const { path } = fiveEntryLog();
  const other = tempLogPath();
  const forged = new AuditLog(other, () => new Date("2026-01-01T00:00:00Z"));
  forged.append("run-1", "call", { step: 0, nested: { b: 2, a: 1 } });
  forged.append("run-1", "call", { step: 99, nested: { b: 2, a: 1 } }); // a validly hashed, different entry 1
  const forgedLine = readFileSync(other, "utf8").trimEnd().split("\n")[1]!;
  rewrite(path, (lines) => [lines[0]!, forgedLine, ...lines.slice(2)]);
  const result = verifyChain(readLog(path));
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.index, 2);
});

test("cutting entries off the end passes the chain check alone, and fails once the expected head is given", () => {
  const { path, log } = fiveEntryLog();
  const head = log.head;
  rewrite(path, (lines) => lines.slice(0, 3));
  assert.equal(verifyChain(readLog(path)).ok, true);
  const result = verifyChain(readLog(path), head);
  assert.equal(result.ok, false);
  assert.match(!result.ok ? result.reason : "", /head/);
});

test("opening an existing log continues its chain", () => {
  const { path } = fiveEntryLog();
  const reopened = new AuditLog(path);
  reopened.append("run-2", "call", { step: 5 });
  const entries = readLog(path);
  assert.equal(entries.length, 6);
  assert.equal(entries[5]!.seq, 5);
  assert.equal(entries[5]!.prev, entries[4]!.hash);
  assert.equal(verifyChain(entries).ok, true);
});

test("the order of keys inside the data does not change the hash", () => {
  const a = tempLogPath();
  const b = tempLogPath();
  const clock = () => new Date("2026-01-01T00:00:00Z");
  new AuditLog(a, clock).append("r", "t", { x: 1, y: { p: 1, q: 2 } });
  new AuditLog(b, clock).append("r", "t", { y: { q: 2, p: 1 }, x: 1 });
  assert.equal(readLog(a)[0]!.hash, readLog(b)[0]!.hash);
});

test("every append leaves all earlier bytes of the file exactly as they were", () => {
  const path = join(mkdtempSync(join(tmpdir(), "agb-log-")), "log.jsonl");
  let earlier = "";
  let log = new AuditLog(path);
  for (let i = 0; i < 6; i++) {
    if (i === 3) log = new AuditLog(path); // reopening the file must not rewrite it either
    log.append("r", "call", { step: i });
    const now = readFileSync(path, "utf8");
    assert.ok(now.startsWith(earlier), `append ${i} changed earlier bytes`);
    assert.ok(now.length > earlier.length);
    earlier = now;
  }
});

test("the log object can append and report its head, and nothing else", () => {
  assert.deepEqual(Object.getOwnPropertyNames(AuditLog.prototype).sort(), ["append", "constructor", "head"]);
});

test("the log source has no call that rewrites, truncates or deletes a file", () => {
  const source = readFileSync(new URL("../src/log.ts", import.meta.url), "utf8");
  assert.match(source, /appendFileSync/);
  assert.doesNotMatch(source, /writeFileSync|truncate|unlink|rmSync/);
});

test("data with an undefined value still verifies after it is read back from disk", () => {
  const path = tempLogPath();
  new AuditLog(path).append("r", "t", { present: 1, missing: undefined });
  assert.deepEqual(verifyChain(readLog(path)), { ok: true, count: 1 });
});

test("values that JSON writes differently from how they sit in memory still verify (undefined in a list, a Date)", () => {
  const path = tempLogPath();
  new AuditLog(path).append("r", "t", { list: [1, undefined, 3], when: new Date("2026-01-01T00:00:00Z") });
  assert.deepEqual(verifyChain(readLog(path)), { ok: true, count: 1 });
});
