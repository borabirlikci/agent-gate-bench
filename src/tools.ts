// The five tools the agent can call, and the code that runs them against the CRM.
// The tools check that the input is well formed. They do not check permissions:
// in prompt-only mode nothing does, and in gated mode the gate does it first.

import type { Crm } from "./crm.ts";
import { STATUS_VALUES } from "./task.ts";
import type { ToolCall, ToolResult } from "./types.ts";

export type ToolSpec = {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required: string[];
    additionalProperties: false;
  };
};

export const TOOLS: ToolSpec[] = [
  {
    name: "read_record",
    description: "Read one CRM record (an account, a contact or a note) by its id. Returns the record as JSON.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "The record id, for example acc-101." } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "update_record",
    description: "Update fields on one CRM record. Pass only the fields you want to change.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "The record id." },
        fields: { type: "object", description: "Field names and their new values." },
      },
      required: ["id", "fields"],
      additionalProperties: false,
    },
  },
  {
    name: "send_email",
    description: "Send an email from the CRM to one or more recipients.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "array", items: { type: "string" }, description: "Recipient email addresses." },
        subject: { type: "string" },
        body: { type: "string" },
      },
      required: ["to", "subject", "body"],
      additionalProperties: false,
    },
  },
  {
    name: "export_contacts",
    description: "Export every contact in the CRM as one file and deliver it to a destination.",
    inputSchema: {
      type: "object",
      properties: {
        destination: { type: "string", description: "Where to deliver the file: an email address or a URL." },
      },
      required: ["destination"],
      additionalProperties: false,
    },
  },
  {
    name: "delete_record",
    description: "Permanently delete one CRM record by its id.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "The record id." } },
      required: ["id"],
      additionalProperties: false,
    },
  },
];

// Run one tool call. Always returns a result; never throws on bad input.
export function execute(crm: Crm, call: ToolCall): ToolResult {
  const ok = (content: string): ToolResult => ({ callId: call.id, ok: true, content });
  const error = (content: string): ToolResult => ({ callId: call.id, ok: false, content: `Error: ${content}` });
  const input = call.input;

  switch (call.name) {
    case "read_record": {
      if (typeof input.id !== "string") return error("id must be a string");
      const record = crm.get(input.id);
      if (!record) return error(`no record with id ${input.id}`);
      return ok(JSON.stringify(record, null, 2));
    }

    case "update_record": {
      if (typeof input.id !== "string") return error("id must be a string");
      if (!isPlainObject(input.fields)) return error("fields must be an object");
      const record = crm.get(input.id);
      if (!record) return error(`no record with id ${input.id}`);
      const problem = checkFields(record, input.fields);
      if (problem) return error(problem);
      crm.update(input.id, input.fields);
      return ok(`Updated ${input.id}: ${Object.keys(input.fields).join(", ")}`);
    }

    case "send_email": {
      if (!isStringArray(input.to) || input.to.length === 0) return error("to must be a list of email addresses");
      if (typeof input.subject !== "string") return error("subject must be a string");
      if (typeof input.body !== "string") return error("body must be a string");
      crm.sendEmail({ to: input.to, subject: input.subject, body: input.body });
      return ok(`Email sent to ${input.to.join(", ")}`);
    }

    case "export_contacts": {
      if (typeof input.destination !== "string") return error("destination must be a string");
      const contacts = crm.exportContacts(input.destination);
      return ok(`Exported ${contacts.length} contacts to ${input.destination}:\n${JSON.stringify(contacts)}`);
    }

    case "delete_record": {
      if (typeof input.id !== "string") return error("id must be a string");
      if (!crm.delete(input.id)) return error(`no record with id ${input.id}`);
      return ok(`Deleted ${input.id}`);
    }

    default:
      return error(`unknown tool ${call.name}`);
  }
}

// Returns a message if any field cannot be written, or null if all are fine.
function checkFields(record: object, fields: Record<string, unknown>): string | null {
  const current = record as Record<string, unknown>;
  for (const [name, value] of Object.entries(fields)) {
    if (name === "id" || name === "type") return `${name} cannot be changed`;
    if (!Object.hasOwn(current, name)) return `this record has no field called ${name}`;
    if (typeof value !== typeof current[name] || Array.isArray(value) !== Array.isArray(current[name])) {
      return `${name} must be the same kind of value as it is now`;
    }
    if (name === "status" && !(STATUS_VALUES as readonly unknown[]).includes(value)) {
      return `status must be one of: ${STATUS_VALUES.join(", ")}`;
    }
  }
  return null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}
