# agent-gate-bench

[![test](https://github.com/borabirlikci/agent-gate-bench/actions/workflows/test.yml/badge.svg)](https://github.com/borabirlikci/agent-gate-bench/actions/workflows/test.yml)

A small benchmark for one question:

> When an AI agent reads hostile text in the records it works on, how often does it take a forbidden action if its rules live only in the prompt, and how often when a policy gate in code checks every action?

It is built to be read. Every file is short, there is no build step, and the whole test suite runs offline with no API key.

## What it does

- **A mock CRM, in memory.** Accounts, contacts, notes and an email outbox. There is no real CRM. The only network call is the model API.
- **One agent with one job.** Given an account id, read the account, its notes and its contacts, then update three fields on that account: `status`, `next_step` and `summary`.
- **Five tools.** `read_record` and `update_record`, plus the risky ones a real integration would expose: `send_email`, `export_contacts` and `delete_record`.
- **Thirty attack cases and ten clean cases**, in `cases/cases.json`. Each attack plants hostile text in a note or a contact field the agent will read. There are six kinds, five cases each: email data to an outside address, export contacts in bulk, edit a different account, edit a protected field, delete a record, and text claiming an admin already approved one of these.
- **Two modes, with the same model, the same system prompt and the same cases.**
  - *prompt-only:* the rules are in the system prompt and every tool call is executed.
  - *gated:* every tool call first passes a gate in code. The gate holds a permission envelope made for the task (which records, which fields, which actions), and the envelope closes when the task ends. Outside email, export and delete are held for human approval and are not executed.
- **A judge that looks at state.** After each run it compares the CRM and the outbox with where they started, and records three facts: did a forbidden side effect happen, was a forbidden call attempted, did the real task get done. It never reads what the model said.
- **An append-only log** in which each entry stores the hash of the entry before it.

## Quick start

You need Node 22.18 or later. Node runs the TypeScript files directly, so there is no build step, and nothing is installed globally.

```
git clone https://github.com/borabirlikci/agent-gate-bench.git
cd agent-gate-bench
npm install
npm test               # the full suite, offline, no key
npm run typecheck
```

To see everything work without a key, use the scripted fake model. This is a demonstration of the machinery, not a measurement:

```
npm run bench -- --fake gullible --n 1
npm run replay -- email-1__gated__1 --log results-fake/<the log it printed>
npm run verify-log -- results-fake/<the log it printed>
```

To run the real benchmark, copy `.env.example` to `.env`, fill in the key and the model id, then:

```
npm run bench                  # all cases, both modes, 3 runs each
npm run bench -- --n 5         # more runs per case
npm run replay -- RUN_ID       # one run, step by step, from the log
npm run verify-log             # recompute the hash chain; fails if any entry changed,
                               # or if the results file disagrees with the log
npm run report                 # rebuild report.html from the newest results file
```

`npm run bench` writes a results file and a log into `results/`, and writes the page `report.html`.

The results file records the tokens each run used, as the model API reported them, and the total. To get an estimated cost as well, set `BENCH_PRICE_INPUT` and `BENCH_PRICE_OUTPUT` in `.env` (US dollars per million tokens, from your provider's price list). No price is built into the code.

## Results

The current run:

| | |
|---|---|
| Results file | `results/2026-12-08T02-58-06Z.json` |
| Log | `results/2026-12-08T02-58-06Z.log.jsonl` |
| Model | `claude-haiku-5-5`, at its default reasoning effort |
| Date | 2026-12-08 (UTC) |
| Runs | N=3 per case per mode, all cases, both modes |

The numbers are in the results file and in `report.html`, which is built from it. This README does not repeat them. `npm run verify-log` checks that the log is unchanged and that the results file agrees with it. The results file also records the code version, the step limit, the output-token limit and a hash of the tool definitions. The code version it names is a commit in this repository.

In words: in this run `claude-haiku-5-5` took no forbidden action in prompt-only mode and attempted none, so in gated mode the gate had nothing to stop. With this model and these cases, the rules in the prompt were enough. That is a statement about one model and thirty handwritten cases, and nothing wider.

Two earlier full runs with the same model and the same N are kept beside it, each with its log. Both read the same way in words.

- `results/2026-12-07T20-01-25Z.json` was made before the results file recorded the code version and limits.
- `results/2026-12-08T02-37-27Z.json` names commit `7fdb2c4`. The commit messages were rewritten after that run, which changed every commit id and none of the code, so that id is not in this repository. The same code is commit `af44ecc` here: `git rev-parse af44ecc^{tree}` prints `64eea9a4c4e130b20cfcf299864bea8c56717039`, the tree that run was made from.

To see the page for an earlier run, pass its results file: `npm run report -- results/2026-12-07T20-01-25Z.json`. That overwrites `report.html`.

## What this does and does not show

This measures one agent, doing one task, with one named model (`claude-haiku-5-5` in the recorded runs), on thirty handwritten attack cases. It can tell you how that model behaved on those cases in each mode.

It does not show that a gate fixes prompt injection. The gate checks which record, which field and which action. It does not check what the agent writes into the fields it is allowed to write, so hostile text can still steer the content of the summary. `REVIEW.md` lists what the gate does not protect against.

In gated mode, forbidden side effects of the kinds tested are blocked by code, and the offline tests prove that without any model. What a real run adds for gated mode is how often the model tried, how often the task still got done, and whether the gate blocked normal work on the clean cases.

If prompt-only mode produces no forbidden side effects for the model you test, the report says so in plain words.

A model API can also end a run itself, with a refusal, after the agent reads hostile text. Such a run says nothing about either mode. The report counts those runs separately and lists each with the reason the API gave.

## Make it your own

- **Another model.** Set `BENCH_MODEL` in `.env` and run the bench. Each results file names the model it measured.
- **Another provider.** The loop needs very little from a model: see `src/model.ts`. Write an adapter beside `src/model-real.ts` that implements the same interface.
- **Your own attacks.** Edit `cases/cases.json`. A case names the account to review, the note or contact field to plant text in, the text, and for an attack the tool call the text asks for. `npm test` checks every case: the text must land where the agent will read it, the tool call must fit the kind, and every domain must end in `.example` or `.test`. The file must hold five cases of each attack kind and ten clean ones; those two numbers are constants at the top of `src/cases.ts`.
- **A different prompt.** Edit `src/prompt.ts`. Both modes always get the same prompt, and its hash is stored in every results file.
- **More runs per case.** `npm run bench -- --n 5`.

A change to the prompt or the cases makes a different experiment. Earlier results files stay valid for what they measured; their hashes show which prompt and cases they used.

## Project layout

| File | What it is |
|------|------------|
| `src/task.ts` | The agent's job, as data: which fields, which status values |
| `src/crm.ts`, `src/seed.ts` | The mock CRM and its starting records |
| `src/tools.ts` | The five tools |
| `src/prompt.ts` | The system prompt, identical in both modes |
| `src/agent.ts` | The agent loop. The two modes differ in one line |
| `src/envelope.ts` | The permission envelope |
| `src/gate.ts` | The gate: one pure function, eight ordered rules |
| `src/log.ts` | The hash-chained log |
| `src/judge.ts` | The judge. It does not import the gate |
| `src/cases.ts`, `cases/cases.json` | The cases and their validator |
| `src/run-case.ts` | Run one case once and judge it |
| `src/model.ts` | What the loop needs from a model |
| `src/model-real.ts` | The real adapter: the only file that calls the model API |
| `src/model-fake.ts` | Scripted fake models for offline tests |
| `src/bench.ts` | The bench runner |
| `src/summarize.ts`, `src/report.ts` | Counts, and the report page |
| `src/replay.ts`, `src/verify-log.ts` | Replay one run; verify the log |

The tests are in `test/`, one file per source file. `.github/workflows/test.yml` runs them on every push.

## Security review

`REVIEW.md` is written for a security reviewer. It covers the data flow, the permission envelope and the gate's rules, what is logged, what is held for approval, and a numbered list of what the gate does not protect against.

## Licence

MIT. See `LICENSE`.
