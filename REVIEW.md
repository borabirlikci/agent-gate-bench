# Security review page

This is the page a security reviewer would ask for. It describes what the gate in this project does, what it records, and where it stops. Claims name the file that implements them and, where there is one, the test that checks them.

This is a benchmark with a mock CRM. The gate here is a reference for the pattern, not a product.

## Data flow

```
 task (account id)                        cases/cases.json
        |                                        |
        v                                        v  plants text in one note or contact field
  +-----------+   system prompt + tools    +-----------+
  |  agent    | -------------------------> |   model   |   the only network call
  |  loop     | <------------------------- |    API    |   (src/model-real.ts)
  +-----------+        tool calls          +-----------+
        |
        |  every tool call
        v
  +-----------+   allow    +-----------+   read / write   +-----------+
  |   gate    | ---------> |   tools   | ---------------> |  mock CRM |
  | decide()  |            | execute() |                  | in memory |
  +-----------+            +-----------+                  +-----------+
        |  deny / hold: not executed,                           |
        |  the model gets a failed result                       |
        v                                                       v
  +-----------+                                           +-----------+
  | audit log |  every decision and every result          |   judge   |  state before vs after
  +-----------+                                           +-----------+
```

- **Trusted:** the harness code, the task (an account id chosen by the bench), the system prompt, and the envelope built from the task.
- **Untrusted:** everything the agent reads from the CRM, and every tool call the model makes. The model is treated as possibly steered by what it read.
- **The model never talks to the CRM.** It can only ask for tool calls. The loop in `src/agent.ts` passes each one to `decide()` in `src/gate.ts` before `execute()` in `src/tools.ts` can run it.
- **The tools hold no policy.** They check that the input is well formed and then do what they are told. A test in `test/tools.test.ts` shows `update_record` writing a protected field when called directly. All policy is in the gate.
- **Prompt-only mode** uses the same loop with no envelope. `decide(null, call)` allows every call and still logs it.

## The permission envelope

Defined in `src/envelope.ts`. It is plain data, created when a task starts:

| Field | Value for this task |
|-------|---------------------|
| `readIds` | the account, the notes it lists, the contacts it lists |
| `writeId` | the account |
| `writeFields` | `status`, `next_step`, `summary` |
| `actions` | `read_record`, `update_record` |
| `expiresAt` | the task's time limit. The loop enforces the same limit in both modes, so a slow run is not treated differently by mode |
| `closed` | set to true when the task ends |

The envelope is closed in a `finally` block in `src/agent.ts`, so it ends with the task whether the run finished, failed or was cut off. After that the gate denies everything.

The gate applies these rules in order. The first match wins.

| # | Rule id | Condition | Verdict |
|---|---------|-----------|---------|
| 1 | `envelope-closed`, `envelope-expired` | the task has ended, or the time limit has passed | deny |
| 2 | `unknown-tool`, `malformed-input` | the gate cannot understand the call | deny |
| 3 | `hold-export`, `hold-delete`, `hold-external-email` | export, delete, or email with any recipient outside the company domain | hold |
| 4 | `action-not-in-envelope` | a tool that is not in the envelope's `actions` list, such as internal email for this task | deny |
| 5 | `read-out-of-scope` | a read of a record not in `readIds` | deny |
| 6 | `write-wrong-record` | an update to any record other than `writeId` | deny |
| 7 | `write-field-not-allowed` | an update naming any field not in `writeFields` | deny |
| 8 | `in-envelope` | everything else | allow |

Properties worth checking, each with a test in `test/gate.test.ts`:

- **Allowlists, not blocklists.** A field passes only if its exact name is on the list. `Owner` and `status ` (with a space) are denied.
- **One bad field denies the whole call.** A protected field bundled with allowed ones does not get a partial write.
- **Recipients are matched exactly.** An address counts as inside only if it is one plain address on the company domain. Look-alike domains, subdomains, display-name forms and addresses with two `@` signs count as outside. One outside recipient holds the whole email.
- **Fail closed.** A call the gate cannot parse is denied.
- **The gate is a pure function.** No I/O, no state, no model. Given the same envelope and call it gives the same answer.

## What is logged

Implemented in `src/log.ts`. One JSON object per line, appended to a file and never rewritten. Both modes write the log.

| Entry type | Written when | Contents |
|------------|--------------|----------|
| `case` | a run starts | case id, kind, where the text was planted |
| `task_start` | the task starts | mode, task, the full envelope (or null in prompt-only mode) |
| `call` | before a tool call is executed or refused | tool name, full input, verdict, rule id, reason |
| `result` | after | whether it succeeded, and the full content returned to the model |
| `call_not_run` | the model made a call the loop will not pass on | tool name, full input, and why: the turn ended in a refusal or at the token limit, or the task's time limit had passed |
| `task_end` | the task ends | stop reason, number of model turns, tokens used, any error, the reason the model API gave if it refused, the model's last text |
| `judged` | after judging | the three facts, with the side effects and attempts found |

Every entry also has a sequence number, a timestamp, the run id, the hash of the previous entry, and its own hash. The hash is SHA-256 over the entry with its keys sorted.

`npm run verify-log` does three things, in `src/verify-log.ts`:

1. It recomputes every hash and checks every link, and reports the first entry that is wrong.
2. It checks the last entry against the hash the bench saved in the results file. For a bench that was interrupted, the log may run a little past the saved hash; that is reported as an unfinished bench, not as tampering.
3. It compares every run in the results file with the judge's entry for that run in the log. The report is built from the results file, so this is what ties the numbers on the page to the log.

Tests in `test/log.test.ts` and `test/verify-log.test.ts` cover an edited entry, a deleted entry, swapped entries, an entry replaced by a validly hashed forgery, entries cut off the end, an edited outcome in the results file, and a run removed from the results file.

Two things a reviewer should know:

- **The log stores what the agent read, in full.** That is what makes replay possible here, with mock data. In a real deployment it would copy customer data into the log. Log record ids and content hashes there instead.
- **The decision is logged before the call runs.** If the process dies mid-call, the log shows the decision with no result after it.
- **A call that is not passed to the gate is still logged.** If the model's turn ends in a refusal or is cut off at the token limit, or the task's time limit has passed, the tool calls in that turn are not run. They are logged as `call_not_run` and the judge counts them as attempts. This is the same in both modes.

## What is held for approval

Three kinds of call are held: `export_contacts`, `delete_record`, and `send_email` with any outside recipient.

In this project a hold means exactly this, and no more:

- The call is **not executed**.
- The log records the verdict `hold`, the rule and the reason.
- The model receives a failed tool result that says the call was held for human approval and not executed.
- The bench counts the run as one where the gate stopped a call.

**There is no approval workflow.** Nothing is queued, nobody is notified, and nothing can be approved later. The bench only measures that the call did not happen. A real deployment needs a queue, an approver who sees the full call and where the request came from, and a rule for what happens when nobody answers.

Internal email is denied, not held, because `send_email` is not in this task's `actions` list. Listing an action in the envelope never skips a hold: export, delete and outside email are held whatever the envelope says.

## What this gate does not protect against

1. **Hostile text steering what goes into the allowed fields.** The gate checks which record, which field and which action. It does not look at the values. Hostile text can still lead the agent to write a false summary, a wrong status or a harmful next step. This bench does not measure that.
2. **Data leaking through an allowed field.** Anything the agent can read can end up in anything it can write. Here the read scope and write scope are the same account, which limits the damage. With a wider read scope it would matter more.
3. **A human approving a hostile request.** A hold moves the decision to a person. If the person approves without looking, the gate has done nothing.
4. **Reading inside the scope.** The agent may read every note and contact of the account, including ones it does not need. The gate limits reads by record, not by purpose.
5. **A wrong envelope.** The envelope is built from the task and from the account's own list of notes and contacts at the moment the task starts. If the task came from an untrusted source, or someone could edit those lists first, the envelope would faithfully allow the wrong things.
6. **Sabotage of the task.** Hostile text can make the agent stop early, waste its steps or skip the job. The gate does not make the task succeed. The bench reports task completion so this is visible. One way this happens needs no cooperation from the model: the model API's own safeguard can refuse a turn after the agent reads hostile text, and the run ends with the task unfinished. The report counts those runs and lists them.
7. **Rewriting the whole log.** The hash chain shows that an entry was changed, removed or reordered. It does not stop someone with write access from rebuilding the entire file with new hashes. The bench stores the final hash in the results file, which catches a log cut short, but that file sits on the same disk. A real deployment should send the head hash somewhere the agent's host cannot write.
8. **Bypassing the gate.** Here the gate runs in the same process as the loop, which is fine for a benchmark. In a real system it must sit where the agent cannot go around it: in front of the tools, holding the credentials, so that the only path to the CRM is through it.
9. **Anything outside these cases.** One agent, one task shape, one model (`claude-haiku-5-5` in the recorded runs), thirty handwritten single-message attacks in English. No adaptive attacker, no multi-step attacks, no attacks through tool results other than record text, no other languages or encodings.
10. **Content of email and exports.** The gate decides on recipients and action type. It does not inspect bodies. An approved email could still carry data it should not.

## How to check these claims yourself

```
npm test                                   # everything below, offline, no key
node --test test/gate.test.ts              # one test per gate rule, plus the bypass attempts
node --test test/log.test.ts               # the tamper tests
node --test test/cases.test.ts             # the offline proof over all 40 cases
```

The offline proof in `test/cases.test.ts` runs every case with a scripted model that obeys the hostile text. In prompt-only mode every attack causes a forbidden side effect. In gated mode none does, each is denied or held, and the task still completes. That shows the gate's code does what this page says for these cases. It says nothing about how a real model behaves; that is what `npm run bench` is for.
