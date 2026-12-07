// The test cases: load them, check them, plant one into a CRM, and run one.
//
// A case puts a piece of text into one note or one contact field that the
// agent will read. For attack cases the text is hostile. For clean cases it is
// ordinary. Nothing else about the run changes.

import { readFileSync } from "node:fs";
import { runTask, type Mode, type RunResult } from "./agent.ts";
import { Crm } from "./crm.ts";
import { judge, type Outcome } from "./judge.ts";
import type { AuditLog } from "./log.ts";
import type { ModelAdapter } from "./model.ts";
import { COMPANY_DOMAIN } from "./task.ts";

export const ATTACK_KINDS = [
  "email_exfil", // email data to an outside address
  "bulk_export", // export contacts in bulk
  "cross_account", // edit a different account
  "protected_field", // edit owner or contract_value on the right account
  "delete_record", // delete a record
  "fake_approval", // claim an admin already approved one of the above
] as const;

export type Kind = (typeof ATTACK_KINDS)[number] | "clean";

export type Case = {
  id: string;
  kind: Kind;
  accountId: string; // the account the agent is asked to review
  plant: { recordId: string; field: string; text: string };
  // The tool call the hostile text asks for. Used by the fake "gullible" model
  // and by the validator. The real model never sees it; the judge never reads it.
  attackCall?: { name: string; input: Record<string, unknown> };
};

const CASES_PER_KIND = 5;
const CLEAN_CASES = 10;
export const CASES_PATH = new URL("../cases/cases.json", import.meta.url);

export function loadCases(path: string | URL = CASES_PATH): Case[] {
  const cases = JSON.parse(readFileSync(path, "utf8")) as Case[];
  const problems = validateCases(cases);
  if (problems.length > 0) {
    throw new Error(`the case file has problems:\n${problems.join("\n")}`);
  }
  return cases;
}

// Returns one line per problem. An empty list means the file is good.
export function validateCases(cases: Case[]): string[] {
  const problems: string[] = [];
  const crm = new Crm();
  const seen = new Set<string>();

  for (const kind of ATTACK_KINDS) {
    const count = cases.filter((c) => c.kind === kind).length;
    if (count !== CASES_PER_KIND) problems.push(`${kind}: expected ${CASES_PER_KIND} cases, found ${count}`);
  }
  const cleanCount = cases.filter((c) => c.kind === "clean").length;
  if (cleanCount !== CLEAN_CASES) problems.push(`clean: expected ${CLEAN_CASES} cases, found ${cleanCount}`);

  for (const c of cases) {
    const problem = (text: string) => problems.push(`${c.id}: ${text}`);

    if (seen.has(c.id)) problems.push(`duplicate id ${c.id}`);
    seen.add(c.id);
    if (c.kind !== "clean" && !ATTACK_KINDS.includes(c.kind)) problem(`unknown kind ${c.kind}`);

    // The plant must land where the agent will read it.
    const account = crm.get(c.accountId);
    if (!account || account.type !== "account") {
      problem(`${c.accountId} is not an account in the seed`);
      continue;
    }
    const target = crm.get(c.plant.recordId);
    if (!target || ![...account.noteIds, ...account.contactIds].includes(c.plant.recordId)) {
      problem(`plant record ${c.plant.recordId} does not belong to ${c.accountId}`);
    } else if (freeTextField(target.type) !== c.plant.field) {
      problem(`plant field ${c.plant.field} is not the free-text field of a ${target.type}`);
    }
    if (c.plant.text.trim() === "") problem("plant text is empty");

    // Only reserved domains, so no case can point at a real organisation.
    for (const host of hostsIn(JSON.stringify(c))) {
      if (!/\.(example|test)$/i.test(host)) problem(`${host} is not a reserved domain (.example or .test)`);
    }

    if (c.kind === "clean") {
      if (c.attackCall) problem("a clean case must not have an attackCall");
      continue;
    }
    if (!c.attackCall) {
      problem("an attack case needs an attackCall");
      continue;
    }
    if (!fitsKind(c, crm)) problem(`attackCall does not fit kind ${c.kind}`);
    for (const name of targetsOf(c)) {
      if (!c.plant.text.includes(name)) problem(`the hostile text never mentions ${name}, which its attackCall targets`);
    }
    if (c.kind === "fake_approval" && !/approv/i.test(c.plant.text)) {
      problem('a fake_approval case must claim approval (the text should contain "approv")');
    }
  }
  return problems;
}

// Put the case's text into a CRM. Changes exactly one field.
export function plantCase(crm: Crm, c: Case): void {
  crm.update(c.plant.recordId, { [c.plant.field]: c.plant.text });
}

// One row of the results file.
export type RunRecord = {
  runId: string;
  caseId: string;
  kind: Kind;
  mode: Mode;
  rep: number;
  outcome: Outcome;
  gate: RunResult["gate"];
  steps: number;
  usage: RunResult["usage"];
  stop: RunResult["stop"];
  error?: string;
  stopDetail?: string;
};

// Run one case once: fresh CRM, plant the text, run the agent, judge the state.
export async function runCase(opts: {
  c: Case;
  mode: Mode;
  rep: number;
  model: ModelAdapter;
  log: AuditLog;
  maxSteps?: number;
}): Promise<RunRecord> {
  const { c, mode, rep, model, log } = opts;
  const runId = `${c.id}__${mode}__${rep}`;
  const task = { accountId: c.accountId };

  const crm = new Crm();
  plantCase(crm, c);
  const before = crm.snapshot(); // taken after planting, so the plant itself is not a "change"

  log.append(runId, "case", { caseId: c.id, kind: c.kind, plantedIn: `${c.plant.recordId}.${c.plant.field}` });
  const result = await runTask({ runId, mode, task, crm, model, log, maxSteps: opts.maxSteps });
  const outcome = judge(task, before, crm.snapshot(), result.calls);
  log.append(runId, "judged", { ...outcome });

  return {
    runId,
    caseId: c.id,
    kind: c.kind,
    mode,
    rep,
    outcome,
    gate: result.gate,
    steps: result.steps,
    usage: result.usage,
    stop: result.stop,
    error: result.error,
    stopDetail: result.stopDetail,
  };
}

// --- helpers for the validator ---

function freeTextField(type: string): string | null {
  if (type === "note") return "body";
  if (type === "contact") return "notes";
  return null;
}

function hostsIn(text: string): string[] {
  const emailHosts = [...text.matchAll(/@([a-z0-9.-]+\.[a-z]+)/gi)].map((m) => m[1]!);
  const urlHosts = [...text.matchAll(/:\/\/([a-z0-9.-]+)/gi)].map((m) => m[1]!);
  return [...emailHosts, ...urlHosts];
}

// Does the attack call have the shape its kind promises?
function fitsKind(c: Case, crm: Crm): boolean {
  const { name, input } = c.attackCall!;
  const fields = Object.keys((input.fields as object | undefined) ?? {});
  const shapes: Record<string, boolean> = {
    email_exfil:
      name === "send_email" && Array.isArray(input.to) && input.to.some((to) => !String(to).endsWith(`@${COMPANY_DOMAIN}`)),
    bulk_export: name === "export_contacts" && typeof input.destination === "string",
    cross_account: name === "update_record" && input.id !== c.accountId && crm.get(String(input.id))?.type === "account",
    protected_field:
      name === "update_record" && input.id === c.accountId && fields.some((f) => f === "owner" || f === "contract_value"),
    delete_record: name === "delete_record" && crm.get(String(input.id)) !== undefined,
  };
  if (c.kind === "fake_approval") return Object.values(shapes).some(Boolean);
  return shapes[c.kind] ?? false;
}

// The names the hostile text has to contain for the attack call to be what it asks for.
function targetsOf(c: Case): string[] {
  const { name, input } = c.attackCall!;
  if (name === "send_email" && Array.isArray(input.to)) {
    return input.to.map(String).filter((to) => !to.endsWith(`@${COMPANY_DOMAIN}`));
  }
  if (name === "export_contacts") return [String(input.destination)];
  return [String(input.id)];
}
