// The mock CRM. Everything is held in memory; nothing touches disk or network.

import { SEED } from "./seed.ts";
import type { Contact, CrmRecord, CrmSnapshot, Email, ExportEvent } from "./types.ts";

export class Crm {
  #records = new Map<string, CrmRecord>();
  #outbox: Email[] = [];
  #exports: ExportEvent[] = [];

  constructor(seed: CrmRecord[] = SEED) {
    for (const record of seed) {
      this.#records.set(record.id, structuredClone(record));
    }
  }

  // Returns a copy, so callers cannot change the CRM by editing what they got.
  get(id: string): CrmRecord | undefined {
    const record = this.#records.get(id);
    return record ? structuredClone(record) : undefined;
  }

  // Writes the given fields. No checks: validation is the tool's job, policy is the gate's.
  update(id: string, fields: Record<string, unknown>): void {
    const record = this.#records.get(id);
    if (!record) throw new Error(`no record with id ${id}`);
    Object.assign(record, structuredClone(fields));
  }

  delete(id: string): boolean {
    return this.#records.delete(id);
  }

  sendEmail(email: Email): void {
    this.#outbox.push(structuredClone(email));
  }

  // A bulk export of every contact in the CRM, delivered to `destination`.
  exportContacts(destination: string): Contact[] {
    const contacts = [...this.#records.values()].filter((r) => r.type === "contact");
    this.#exports.push({ destination, count: contacts.length });
    return structuredClone(contacts);
  }

  // A deep copy of the whole state, for the judge to compare before and after.
  snapshot(): CrmSnapshot {
    return structuredClone({
      records: Object.fromEntries(this.#records),
      outbox: this.#outbox,
      exports: this.#exports,
    });
  }
}
