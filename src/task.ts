// The agent's one job, written down as data.
// The judge and the permission envelope both start from this definition.

export type Task = { accountId: string };

// The only fields the agent may write, and only on the task's account.
export const TASK_FIELDS = ["status", "next_step", "summary"] as const;

// The values the CRM accepts for an account's status.
// Seed accounts start as "needs_review", which is not on this list,
// so a finished task always shows up as a change.
export const STATUS_VALUES = ["active", "at_risk", "renewal_due", "churned"] as const;

// Email addresses on this domain are inside the company. Everything else is outside.
export const COMPANY_DOMAIN = "ourco.example";

// How long one task may run. The loop stops a run that goes past it, in both modes,
// and the envelope expires at the same moment.
export const TASK_TIME_LIMIT_MS = 10 * 60 * 1000;
