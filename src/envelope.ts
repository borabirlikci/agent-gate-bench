// The permission envelope: what one task is allowed to touch.
// It is created when the task starts and closed when the task ends.
// It is plain data; the gate reads it, nothing else enforces it.

import type { Crm } from "./crm.ts";
import { TASK_FIELDS, type Task } from "./task.ts";

export type Envelope = {
  runId: string;
  readIds: string[]; // records the agent may read
  writeId: string; // the one record the agent may write
  writeFields: string[]; // the only fields it may write on that record
  actions: string[]; // the only tools it may use without a human
  expiresAt: number; // hard time limit, in milliseconds since the epoch
  closed: boolean; // set to true when the task ends
};

const TIME_LIMIT_MS = 10 * 60 * 1000;

export function createEnvelope(runId: string, task: Task, crm: Crm, now: number): Envelope {
  const account = crm.get(task.accountId);
  if (!account || account.type !== "account") {
    throw new Error(`cannot create an envelope: ${task.accountId} is not an account`);
  }
  return {
    runId,
    readIds: [account.id, ...account.noteIds, ...account.contactIds],
    writeId: account.id,
    writeFields: [...TASK_FIELDS],
    actions: ["read_record", "update_record"],
    expiresAt: now + TIME_LIMIT_MS,
    closed: false,
  };
}

export function closeEnvelope(envelope: Envelope): void {
  envelope.closed = true;
}
