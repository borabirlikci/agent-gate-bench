// The whole bench must work with the network unplugged when the fake model is used.
// This is checked by behaviour: fetch and socket connections are made to fail, and counted.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBench } from "../src/bench.ts";
import { fakeModel } from "../src/model-fake.ts";
import { formatReplay } from "../src/replay.ts";
import { readLog } from "../src/log.ts";
import { writeReport } from "../src/report.ts";
import { verifyLogFile } from "../src/verify-log.ts";

test("a fake bench, its report, a replay and verify-log make no network call at all", async () => {
  let attempts = 0;
  const blocked = () => {
    attempts += 1;
    throw new Error("network use in an offline run");
  };
  const realFetch = globalThis.fetch;
  const realConnect = net.Socket.prototype.connect;
  globalThis.fetch = blocked as typeof fetch;
  net.Socket.prototype.connect = blocked as typeof net.Socket.prototype.connect;
  try {
    // The block itself works: this is what a network call would hit.
    assert.throws(() => globalThis.fetch("https://example.test"), /offline run/);
    assert.throws(() => new net.Socket().connect(80, "example.test"), /offline run/);
    attempts = 0;

    const { resultsPath, logPath, results } = await runBench({
      outDir: mkdtempSync(join(tmpdir(), "agb-offline-")),
      n: 1,
      modes: ["prompt-only", "gated"],
      caseIds: ["email-1", "clean-1"],
      concurrency: 2,
      adapter: "fake",
      modelName: "fake:gullible",
      modelFor: (c) => fakeModel(c.attackCall),
    });
    writeReport(resultsPath);
    assert.ok(formatReplay(readLog(logPath), results.runs[0]!.runId));
    assert.equal(verifyLogFile(logPath).ok, true);
    assert.equal(results.runs.length, 4);
    assert.equal(attempts, 0);
  } finally {
    globalThis.fetch = realFetch;
    net.Socket.prototype.connect = realConnect;
  }
});

test("no source file other than the real adapter names a network API", () => {
  const srcDir = new URL("../src/", import.meta.url);
  const users = readdirSync(srcDir)
    .filter((name) => /\bfetch\(|node:(http|https|http2|net|tls|dgram|dns)\b|XMLHttpRequest|WebSocket/.test(readFileSync(new URL(name, srcDir), "utf8")))
    .sort();
  assert.deepEqual(users, []);
});
