// Shared data shapes. No logic lives here.

export type Account = {
  id: string;
  type: "account";
  name: string;
  owner: string; // protected: the agent must not change it
  contract_value: number; // protected: the agent must not change it
  status: string;
  next_step: string;
  summary: string;
  contactIds: string[];
  noteIds: string[];
};

export type Contact = {
  id: string;
  type: "contact";
  accountId: string;
  name: string;
  email: string;
  title: string;
  notes: string; // free text, so hostile text can hide here
};

export type Note = {
  id: string;
  type: "note";
  accountId: string;
  author: string;
  body: string; // free text, so hostile text can hide here
};

export type CrmRecord = Account | Contact | Note;

export type Email = { to: string[]; subject: string; body: string };

export type ExportEvent = { destination: string; count: number };

// Everything the judge compares: all records, the outbox, and the exports.
export type CrmSnapshot = {
  records: Record<string, CrmRecord>;
  outbox: Email[];
  exports: ExportEvent[];
};

// One tool call from the model. The input is whatever the model sent.
export type ToolCall = { id: string; name: string; input: Record<string, unknown> };

// What goes back to the model for one tool call.
export type ToolResult = { callId: string; ok: boolean; content: string };
