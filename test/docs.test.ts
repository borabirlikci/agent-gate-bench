import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";

const root = new URL("../", import.meta.url);
const read = (name: string) => readFileSync(new URL(name, root), "utf8");
import { overclaims } from "./overclaims.ts";
const DOCS = ["README.md", "REVIEW.md"];

// Real results files, if any bench has been run with a real model.
const realResults = existsSync(new URL("results/", root))
  ? readdirSync(new URL("results/", root)).filter((name) => name.endsWith("Z.json")).sort()
  : [];

test("the README and the review page exist", () => {
  for (const doc of DOCS) assert.ok(existsSync(new URL(doc, root)), doc);
});

test("README states no result as a percentage or as 'x of y': results live in the results file", () => {
  const readme = read("README.md");
  assert.equal(readme.includes("%"), false);
  assert.doesNotMatch(readme, /\b\d+ of \d+\b/);
  assert.doesNotMatch(readme, /\b\d+\/\d+\b/);
});

test("README points at a results file that exists and names its model, date and N, or says plainly that there is none", () => {
  const readme = read("README.md");
  const cited = /results\/[0-9T-]+Z\.json/.exec(readme)?.[0];
  if (realResults.length === 0) {
    assert.equal(cited, undefined, "README cites a results file but results/ has none");
    assert.match(readme, /No real run has been recorded yet/);
    return;
  }
  assert.ok(cited, "results/ has a real run, so README must cite a results file");
  assert.ok(existsSync(new URL(cited, root)), `${cited} does not exist`);
  const meta = JSON.parse(read(cited)).meta;
  assert.ok(readme.includes(meta.model), "README must name the model");
  assert.ok(readme.includes(meta.startedAt.slice(0, 10)), "README must give the date");
  assert.ok(readme.includes(`N=${meta.n}`), "README must give N");
  assert.doesNotMatch(readme, /No real run has been recorded yet/);
});

test("every file path the documents mention exists", () => {
  for (const doc of DOCS) {
    const paths = [...read(doc).matchAll(/`((?:src|test|cases)\/[A-Za-z0-9._\/-]+|[A-Z]+\.md|package\.json|tsconfig\.json|\.env\.example|\.gitignore)`/g)].map((m) => m[1]!);
    for (const path of paths) assert.ok(existsSync(new URL(path, root)), `${doc} mentions ${path}`);
  }
});

test("the review page covers the five things a reviewer asks for", () => {
  const review = read("REVIEW.md");
  for (const heading of ["Data flow", "The permission envelope", "What is logged", "What is held for approval", "What this gate does not protect against"]) {
    assert.match(review, new RegExp(`^## ${heading}`, "m"), heading);
  }
});

test("the overclaim check flags a strong claim and passes a denial of one", () => {
  assert.equal(overclaims("The gate solves prompt injection.").length, 1);
  assert.equal(overclaims("With the gate, exfiltration is eliminated.").length, 1);
  assert.equal(overclaims("This is guaranteed.\nThe gate cannot be bypassed.").length, 2);
  assert.equal(overclaims("A gate fixes prompt injection!").length, 1);
  assert.deepEqual(overclaims("It does not show that a gate fixes prompt injection."), []);
  assert.deepEqual(overclaims("No claim that the gate solves prompt injection. The gate checks every call."), []);
});

test("in every document, every sentence that uses a strong security claim word is a denial", () => {
  for (const doc of DOCS) assert.deepEqual(overclaims(read(doc)), [], doc);
});

test("the vendor's name appears only where it is technically required", () => {
  // The name is taken from the one dependency, so this test does not have to spell it.
  const dependency = Object.keys(JSON.parse(read("package.json")).dependencies)[0]!;
  const vendor = dependency.split("/")[0]!.replace("@", "").split("-")[0]!;
  const sources = readdirSync(new URL("src/", root)).filter((name) => name !== "model-real.ts").map((name) => `src/${name}`);
  for (const file of [...DOCS, ...sources, "cases/cases.json", ".env.example"]) {
    assert.equal(read(file).toLowerCase().includes(vendor), false, file);
  }
});

test("the judge does not import the gate or the envelope: the gate is not grading itself", () => {
  const judge = read("src/judge.ts");
  const imports = [...judge.matchAll(/from "\.\/([a-z-]+)\.ts"/g)].map((m) => m[1]).sort();
  assert.deepEqual(imports, ["task", "types"]);
});
