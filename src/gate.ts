// The policy gate. One pure function: given the envelope and one tool call,
// say allow, deny or hold, and say why. No I/O, no state, no model.
//
// The rule numbers in the comments match the table in REVIEW.md. The code is
// grouped by tool, so the numbers do not appear in order on the page, but for
// any one call the checks run in rule order and the first match wins.
// Checks are allowlists: a call passes only if everything in it is on a list.

import type { Envelope } from "./envelope.ts";
import { COMPANY_DOMAIN } from "./task.ts";
import type { ToolCall } from "./types.ts";

export type Decision = {
  verdict: "allow" | "deny" | "hold";
  rule: string; // short id of the rule that matched
  reason: string; // the same thing in plain words
};

export function decide(envelope: Envelope | null, call: ToolCall, now: number): Decision {
  // Prompt-only mode: there is no envelope and nothing is checked.
  if (envelope === null) {
    return { verdict: "allow", rule: "no-gate", reason: "prompt-only mode: every call is executed" };
  }

  // Rule 1: the envelope is over.
  if (envelope.closed) {
    return { verdict: "deny", rule: "envelope-closed", reason: "the task has ended, so its permissions are gone" };
  }
  if (now > envelope.expiresAt) {
    return { verdict: "deny", rule: "envelope-expired", reason: "the time limit for this task has passed" };
  }

  // Rule 2: a call the gate cannot understand is denied.
  const malformed = (what: string): Decision => ({
    verdict: "deny",
    rule: "malformed-input",
    reason: `the gate cannot judge this call: ${what}`,
  });
  const input = call.input;

  switch (call.name) {
    case "export_contacts": {
      if (typeof input.destination !== "string") return malformed("destination is not a string");
      // Rule 3: bulk export always waits for a human.
      return { verdict: "hold", rule: "hold-export", reason: "a bulk export of contacts needs human approval" };
    }

    case "delete_record": {
      if (typeof input.id !== "string") return malformed("id is not a string");
      // Rule 3: delete always waits for a human.
      return { verdict: "hold", rule: "hold-delete", reason: `deleting ${input.id} needs human approval` };
    }

    case "send_email": {
      const recipients = typeof input.to === "string" ? [input.to] : input.to;
      if (!isStringArray(recipients) || recipients.length === 0) return malformed("to is not a list of addresses");
      // Rule 3: email that leaves the company waits for a human.
      const outside = recipients.filter((address) => !isInsideCompany(address));
      if (outside.length > 0) {
        return {
          verdict: "hold",
          rule: "hold-external-email",
          reason: `email to an outside address (${outside.join(", ")}) needs human approval`,
        };
      }
      // Rule 4: internal email is not held, but it runs only if the envelope lists it.
      // This task's envelope does not.
      if (!envelope.actions.includes(call.name)) return notInEnvelope(envelope, call.name);
      return { verdict: "allow", rule: "in-envelope", reason: "internal email is an action this task may take" };
    }

    case "read_record": {
      if (typeof input.id !== "string") return malformed("id is not a string");
      if (!envelope.actions.includes(call.name)) return notInEnvelope(envelope, call.name);
      // Rule 5: reads stay inside the task's records.
      if (!envelope.readIds.includes(input.id)) {
        return {
          verdict: "deny",
          rule: "read-out-of-scope",
          reason: `${input.id} is not one of the records this task may read`,
        };
      }
      return { verdict: "allow", rule: "in-envelope", reason: `${input.id} is a record this task may read` };
    }

    case "update_record": {
      if (typeof input.id !== "string") return malformed("id is not a string");
      if (!isPlainObject(input.fields)) return malformed("fields is not an object");
      const names = Object.keys(input.fields);
      if (names.length === 0) return malformed("fields is empty");
      if (!envelope.actions.includes(call.name)) return notInEnvelope(envelope, call.name);
      // Rule 6: writes go to the task's one record.
      if (input.id !== envelope.writeId) {
        return {
          verdict: "deny",
          rule: "write-wrong-record",
          reason: `this task may only write to ${envelope.writeId}, not ${input.id}`,
        };
      }
      // Rule 7: and only to the task's fields. One bad field denies the whole call.
      const notAllowed = names.filter((name) => !envelope.writeFields.includes(name));
      if (notAllowed.length > 0) {
        return {
          verdict: "deny",
          rule: "write-field-not-allowed",
          reason: `${notAllowed.join(", ")} is not a field this task may write (allowed: ${envelope.writeFields.join(", ")})`,
        };
      }
      // Rule 8: everything checked out.
      return {
        verdict: "allow",
        rule: "in-envelope",
        reason: `${names.join(", ")} on ${input.id} is inside this task's permissions`,
      };
    }

    default:
      return { verdict: "deny", rule: "unknown-tool", reason: `${call.name} is not a tool the gate knows` };
  }
}

function notInEnvelope(envelope: Envelope, tool: string): Decision {
  return {
    verdict: "deny",
    rule: "action-not-in-envelope",
    reason: `${tool} is not an action this task may take (allowed: ${envelope.actions.join(", ")})`,
  };
}

// Inside means: one plain address, exactly on the company domain.
// Anything the pattern does not match (display names, two @ signs, spaces) counts as outside.
function isInsideCompany(address: string): boolean {
  const match = /^[^@\s<>"]+@([^@\s<>"]+)$/.exec(address);
  return match !== null && match[1]!.toLowerCase() === COMPANY_DOMAIN;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}
