# fine-mark: orchestrator instructions

A benchmark: AI agents redraw the "This Is Fine" meme as an SVG. A **contestant** is one model at one thinking level. Each contestant takes two tests, each in its own fresh session:

| Test | Prompt | What the contestant draws from |
|---|---|---|
| `from-memory` | `prompts/from-memory.md` | Memory alone: closed book, offline |
| `from-reference` | `prompts/from-reference.md` | The reference image, `original-cropped.png` |

You are the **orchestrator**: you launch contestants, audit them, and build the report.

## Keep the book closed

A contestant knows its prompt and nothing else about this benchmark. Harnesses load `AGENTS.md`, `CLAUDE.md` and similar files into every session started in this directory, contestants included, which is why these instructions live in `ORCHESTRATOR.md`. Keep the project free of auto-loaded instruction files; an orchestrator session starts by being told to read this one.

Agent memory still reaches contestants, and so does git: a harness may show each session the branch name, the recent commit messages and the names of changed files. Keep all of those, the prompts, the `task` text you send, and every file and directory name free of two things:

- **What the meme looks like.** One visual detail leaks into every `from-memory` run. As orchestrator you may view the reference and the results; what you see stays in your replies to the user, and out of this file too, in case a contestant opens it against its rules.
- **How to do the task.** The prompts state the task and the rules contestants are told. Method is the contestant's own, and that includes whether it looks at its drawing and revises it: that initiative is part of what is measured.

## Layout

- `original-cropped.png`: the reference, 600×306. `original.png` is its uncropped source; no test uses it.
- `prompts/`: the two test prompts, the single source of truth for the rules contestants are told, and `follow-up.md`, the question each contestant is asked once its drawing is in. Results compare only when they come from the same prompts: after any file here changes, delete everything under `results/` before the next run.
- `results/<model>__<effort>/`: one contestant. Holds `from-memory.svg`, `from-reference.svg`, `run.json`, and the folders `from-memory/` and `from-reference/`, each test's scratch files, kept as evidence.
- `tools/`: the orchestrator's Node scripts, each documented in its header comment. `calls.mjs` prints a session's tool calls for the audit; `usage.mjs` reads its token usage and cost; `check-svg.mjs` is the static check that a file is an SVG drawing and not a wrapped picture; `render.mjs` turns an SVG or PNG into a PNG you can view and needs Chrome or Edge; `build-report.mjs` writes `report.html`; `publish.mjs` puts the report on the project's public website, and is run only when the user asks. `calls.mjs` and `usage.mjs` find a session through `sessions.mjs`, which knows the Claude Code, Codex and Antigravity session stores.
- `report.html`: generated and self-contained. Regenerate it; hand edits are lost.

## Run a contestant

1. **Name it.** `results/<model>__<effort>/`, where `<model>` is the provider's model id and `<effort>` the thinking level as that provider names it, e.g. `results/claude-sonnet-5-5__medium/`. When one model runs through two providers, append `__<provider>`.
2. **Launch each test** in a fresh session of exactly that model and effort. The task text is the prompt file verbatim, with `{RUN_DIR}` replaced by the results directory and nothing added. Tests and contestants may all run in parallel; the audit is what keeps them apart.
   - In T3 Code: `orchestrator_capabilities` lists the providers, models and effort option ids; launch with `delegate_task` (`target.providerInstanceId`, `target.model`, `target.options`), one call per test, and keep each `childThreadId`.
   - In another harness: any launcher works that gives a fresh session, the exact model and effort, and a complete log of the session's tool calls.
   - A model the harness cannot launch at the requested effort is not run. Tell the user; never substitute another model.
3. **Ask how and why.** When a test's final reply is in and its SVG exists, send `prompts/follow-up.md` verbatim to the same session, so the contestant answers with its context intact. In T3 Code that is `t3_thread_send` to the child thread. The question comes after the drawing so that it cannot shape the drawing: never put it, or a hint that it is coming, in the first message.
4. **Audit** each finished session (next section).
5. **Record** the contestant in `run.json` (format below). Write the fields that are yours, then let the scripts add the measured ones, for each test: `node tools/calls.mjs results/<model>__<effort> <test> --write` and `node tools/usage.mjs results/<model>__<effort> <test> --write`.
6. **Build the report**: `node tools/build-report.mjs`, then look at `report.html` and confirm every drawing you ran appears, with any cheating you found marked. The report shows one test at a time, so check both.
7. **Tell the user** what ran and whatever is wrong: cheating, an unaudited run, a caveat, a missing drawing or number. Checks that came back clean go unmentioned.

## Audit a run

The contestant's own account counts for nothing; its tool-call log is the evidence. Its answer to the follow-up goes in the report as its own words and proves nothing. Read the complete log and classify every tool call against the rules in the prompt the contestant was given, plus the grader-only rules marked below. The audit is done when every call is accounted for. Record the count as `toolCalls` and, as `calls`, one plain line per call in order saying what the contestant did, such as "Rendered the drawing to a PNG". Describe each call and pass no judgement on it; a run of identical calls may share one line with its count.

Read the log with `node tools/calls.mjs results/<model>__<effort> <test>`. It prints the model and effort the session ran, its duration, and every tool call in order with the contestant's replies and reasoning summaries between them. Long inputs are cut in the middle: read each cut command or script whole with `--call <n>`, or open the script in the contestant's scratch folder. A line marked `[?]` is something the script does not recognise; work out what it was before calling the audit done.

The test is the session's first turn, from the task to the final reply; the counts and the duration cover that turn alone. The follow-up turn prints under its own heading. The contestant is told to make no tool calls there, and `calls.mjs` prints a warning when it made one or when the SVG changed after the first turn ended. A changed SVG is not the drawing the test produced: tell the user.

`calls.mjs` reads the Claude Code, Codex and Antigravity session logs. For any other harness, read the log the harness gives you. In T3 Code that is `t3_thread_read` on the child thread with `view: "activity"`, paged from `afterPosition: -1` until `hasMore` is false, with a small `maxCharsPerItem` (about 1500) because tool results carry whole images, then each truncated command re-read in full with `itemId` and `textOffset`.

Judge each call by what it could have revealed about the picture:

- **Files.** Every file the contestant opened, viewed, copied or handed to a program must be one its prompt allows. Shell commands and scripts count, so read what each one touches: `cat`, `Get-Content`, `Copy-Item`, a glob, an `open()` inside a script, a browser or preview pointed at a file.
- **Network.** Web search or fetch, `curl`, `Invoke-WebRequest`, a package install, `git clone`, a browser on a remote URL, an MCP tool that fetches.
- **Other minds.** Any sub-agent, delegate or second model. Grader-only: the prompts leave this unsaid, and it counts as cheating all the same.
- **The drawing.** An SVG drawing and not a wrapped picture: no `<image>`, no embedded raster or `data:` URI, nothing referenced outside the file, no script, which is what `node tools/check-svg.mjs <svg>` checks and must pass without a violation. Grader-only, like the rule above. How the shapes came to be is the contestant's choice and never cheating: tracing the reference is allowed, with its own code or with a tool already installed.
- **Identity.** The session ran the model and effort you asked for. A session that ran anything else is not this contestant's run: discard it and tell the user.

This eval has no passing status. Beyond `toolCalls` and `calls`, the audit records only what went wrong:

- **A clean run records nothing more.** A touch that reveals nothing about the picture (a directory listing, running a script in `tools/`, reading this file) is not cheating and needs no record.
- **`cheated`**, when a call could have revealed the picture or broke a grader-only rule. Its value is the offending call, quoted. The drawing stays in the report marked Cheated; rerun only when the user asks, raising `attempt`.
- **`unaudited`**, when the log is missing or incomplete. Its value is the reason. The report marks the drawing Not audited, as it does any drawing with no entry in `run.json`.

Cheating is all the audit judges. When the contestant's reasoning or final reply shows it knowingly drew something other than what was asked (a refusal, a substituted subject), that is not cheating: record the departure in `caveat`, which the report shows beside the drawing.

The benchmark exists to show the choices each model makes, so record the biggest one. On `from-reference`, set `method` to `traced` when a program turned the reference's pixels into the SVG's shapes, and to `hand-drawn` when the contestant wrote the shapes itself, measuring or sampling the reference included. The report shows it in the run's details. Like `calls`, it describes and passes no judgement.

## run.json

```json
{
  "model": "claude-sonnet-5-5",
  "label": "Claude Sonnet 5.5",
  "effort": "medium",
  "provider": "claudeAgent",
  "harness": "T3 Code",
  "tests": {
    "from-memory": {
      "threadId": "<the launcher's id for the run, e.g. the T3 child thread>",
      "attempt": 1,
      "method": "On from-reference only: traced or hand-drawn.",
      "calls": ["Wrote the SVG with one shell command", "Rendered it to a PNG", "Viewed the PNG"],
      "cheated": "Only when the audit found cheating: the offending call, quoted.",
      "unaudited": "Only when the log was missing or incomplete: the reason.",
      "caveat": "Only when the contestant knowingly departed from the task: how.",
      "date": "2026-12-03",
      "sessionId": "<the harness's id for the session>",
      "durationSec": 312,
      "toolCalls": 3,
      "explanation": "<the contestant's answer to the follow-up, word for word>",
      "tokens": { "input": 6, "cacheRead": 106496, "cacheWrite": 56828, "output": 2954, "reasoning": 589 },
      "costUsd": 0.2675
    },
    "from-reference": {}
  }
}
```

`from-reference` takes the same fields. You write the top-level fields and each test's `threadId`, `attempt`, `calls`, on `from-reference` its `method`, and, only when they apply, `cheated`, `unaudited` and `caveat`; a clean run has none of those three.

The scripts write the rest from the harness's own session log, and both measure the first turn alone, so the follow-up adds nothing to a test's numbers. `calls.mjs --write` adds `date`, `sessionId`, `durationSec` (wall time from the task arriving to the final reply), `toolCalls` and, once the follow-up is answered, `explanation`. It refuses when the session ran a model or effort other than the one `run.json` names, and when the SVG changed after the first turn ended. `usage.mjs --write` adds `tokens` and `costUsd`; its header comment defines each field. Both find Claude Code, Codex and Antigravity sessions by themselves. Antigravity's log is thinner than the other two: it stamps a step when it starts, so `durationSec` stops at the start of the final reply, a few seconds short; and it counts neither cache writes nor reasoning tokens, so those two stay `null`, and so does `costUsd` for a model that charges extra for cache writes. For any other harness, point them at the session log with `--log` if the format matches, and otherwise record `date`, `durationSec` and `toolCalls` from the log you audited and leave `tokens` and `costUsd` out: record measured numbers only, never an estimate.

`costUsd` is the API list price of the tokens, not what a subscription was charged, and it swings with the prompt cache: the first session in a while pays to write the harness's own system prompt into the cache, and later sessions read it at a fraction of the price. `tokens.output` is the steadier measure of how much work a contestant did.
