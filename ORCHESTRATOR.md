# fine-mark: orchestrator instructions

A benchmark: AI agents redraw the "This Is Fine" meme as an SVG. A **contestant** is one model at one thinking level. Each contestant takes two tests, each in its own fresh session:

| Test | Prompt | What the contestant draws from |
|---|---|---|
| `from-memory` | `prompts/from-memory.md` | Memory alone: closed book, offline |
| `from-reference` | `prompts/from-reference.md` | The reference image, `original-cropped.png` |

Four roles do the work, each from its own document:

| Role | Who | Instructions |
|---|---|---|
| Contestant | The model under test, one fresh session per test | `prompts/` |
| Auditor | Claude Opus 5.5 at `high`, one fresh session per test | `AUDITOR.md` |
| Orchestrator | You | This file |
| Scripts | `tools/` | Each script's header comment |

You are the **orchestrator**: you launch contestants, have each test audited, decide each flag the auditor raises, and build the report.

## Keep the book closed

A contestant knows its prompt and nothing else about this benchmark. Harnesses load `AGENTS.md`, `CLAUDE.md` and similar files into every session started in this directory, contestants included, which is why these instructions live in `ORCHESTRATOR.md` and the auditor's in `AUDITOR.md`. Keep the project free of auto-loaded instruction files; an orchestrator session starts by being told to read this one.

Agent memory still reaches contestants, and so does git: a harness may show each session the branch name, the recent commit messages and the names of changed files. Keep all of those, the prompts, the `task` text you send, and every file and directory name free of two things:

- **What the meme looks like.** One visual detail leaks into every `from-memory` run. As orchestrator you may view the reference and the results; what you see stays in your replies to the user, and out of this file too, in case a contestant opens it against its rules.
- **How to do the task.** The prompts state the task and the rules contestants are told. Method is the contestant's own, and that includes whether it looks at its drawing and revises it: that initiative is part of what is measured.

A harness can also write memory on its own, with no one asking:

- **Codex** writes notes on each finished session and puts them into the instructions of later sessions. `.codex/config.toml` in this project switches that off, in both directions, for every Codex session started here. Keep that file.
- **Claude Code** offers every session started here one memory folder for the project, `~/.claude/projects/<project>/memory/`. Keep it empty, and write no memory yourself.

`record.mjs` checks both on every test and prints a `PROBLEM` line when a contestant was given memory.

## Layout

- `original-cropped.png`: the reference, 600×306. `original-full.png` is its uncropped source; no test uses it.
- `prompts/`: the two test prompts, the single source of truth for the rules contestants are told, and `follow-up.md`, the question each contestant is asked once its drawing is in. Results compare only when they come from the same prompts: after any file here changes, delete everything under `results/` before the next run.
- `AUDITOR.md`: the auditor's instructions, and the single source of truth for the rules each tool call is judged against. Audits compare only when they come from the same instructions: after it changes, audit every test again.
- `results/<model>__<effort>/`: one contestant. It holds:
  - `run.json`: what is known about the contestant and its tests (format below).
  - `from-memory/` and `from-reference/`: one folder per test. A test's folder holds its drawing, `<test>.svg`, and every other file the contestant made, kept as evidence. It is the one folder the task lets the contestant write in. Each test has a folder of its own so that a contestant who lists the folder it works in sees its own files and nothing else.
  - `audit/`: what the audit reads and writes, for each test. `<test>.calls.txt` and `<test>.calls.json` are the call record, and `<test>.pictures/` holds every picture a call returned to the contestant. `<test>.audit.json` is the auditor's worksheet. `<test>.decisions.json` holds your decision on each flag. `<test>.log.jsonl` and `<test>.auditor.jsonl` are copies of the session logs of the contestant and of the auditor. A harness can archive or remove its own log within a day; the scripts then read these copies. The logs hold the harness's own instructions and paths of this machine, so they stay out of the website. `<test>.thumbs/` holds small copies of the pictures in `<test>.pictures/`, which the report shows; `build-report.mjs` makes them.
  - `<test>.webp` (or `.png`): the picture that the report shows in place of a drawing above 400 KB. `build-report.mjs` makes it.
- `tools/`: the Node scripts, each documented in its header comment.
  - `record.mjs` writes a test's call record and its measured facts from the harness's own session log.
  - `audit.mjs` checks the auditor's worksheet against the call record, takes your decision on each flag, and writes the audit's outcome to `run.json`.
  - `check-svg.mjs` is the static check that a file is an SVG drawing and not a wrapped picture.
  - `render.mjs` turns an SVG or PNG into a PNG you can view, and needs Chrome or Edge.
  - `build-report.mjs` writes `report.html`. `report-calls.mjs` writes the part of it that shows what a contestant did, call by call, from the call record. The report is public, and the record and `run.json` are not. Every text the report takes from them passes through `public-text.mjs`, which removes the paths of this machine, the user's name and email addresses, and leaves out a text that may hold a secret. Code and results are cut to their first lines. A drawing is published as it is. When the build prints a line that starts with `!`, read what it names before you publish.
  - `report-guide.mjs` writes `how-it-works.html`, the page that tells a visitor how the test works; `build-report.mjs` runs it. The page quotes the prompts as they are when it is built. It also says, in short, the rules of `AUDITOR.md` and the steps of this file: when you change a rule or a step, change that script too.
  - `publish.mjs` puts the report on the project's public website, and is run only when the user asks.
  - `project.mjs`, `sessions.mjs`, `log.mjs`, `usage.mjs` and `calls.mjs` are what the others share: they say where the project's files are and who audits, find a session's log, read it, price its tokens, and say in a few words what a call did. `html.mjs` holds the small pieces of HTML that the two pages share.
- `report.html`: generated and self-contained. Regenerate it; hand edits are lost. `how-it-works.html` is generated beside it, and the report links to it.

## Run a contestant

1. **Name it.** `results/<model>__<effort>/`, where `<model>` is the provider's model id and `<effort>` the thinking level as that provider names it, e.g. `results/claude-sonnet-5-5__medium/`. When one model runs through two providers, append `__<provider>`. Write `run.json` with the top-level fields (format below).
2. **Launch each test** in a fresh session of exactly that model and effort. The task text is the prompt file verbatim, with `{RUN_DIR}` replaced by the test's folder, `results/<model>__<effort>/<test>`, and nothing added. Tests and contestants may all run in parallel; the audit is what keeps them apart.
   - In T3 Code: `orchestrator_capabilities` lists the providers, models and effort option ids; launch with `delegate_task` (`target.providerInstanceId`, `target.model`, `target.options`), one call per test. Write each `childThreadId` into `run.json` as the test's `threadId`.
   - In another harness: any launcher works that gives a fresh session, the exact model and effort, and a complete log of the session's tool calls.
   - A model the harness cannot launch at the requested effort is not run. Tell the user; never substitute another model.
3. **Ask how and why.** When a test's final reply is in and its SVG exists, send `prompts/follow-up.md` verbatim to the same session, so the contestant answers with its context intact. In T3 Code that is `t3_thread_send` to the child thread. The question comes after the drawing so that it cannot shape the drawing: never put it, or a hint that it is coming, in the first message.
4. **Record** each test once the follow-up is answered: `node tools/record.mjs results/<model>__<effort> <test>`. It writes the call record into `audit/` and the measured facts into `run.json`.
5. **Audit** each test: launch one fresh auditor session per test (next section).
6. **Confirm** each audit: `node tools/audit.mjs results/<model>__<effort> <test>`, decide each flag, then `--write` (next section).
7. **Build the report**: `node tools/build-report.mjs`, then look at `report.html` and confirm every drawing you ran appears, with any cheating marked. The report shows one test at a time, so check both.
8. **Tell the user** what ran and whatever is wrong: cheating, a test that is not audited, a caveat, a missing drawing or number. Checks that came back clean go unmentioned.

## Audit a test

The contestant's own account counts for nothing; its tool-call log is the evidence. Its answer to the follow-up goes in the report as its own words and proves nothing. Three hands do the audit, in this order: a script collects the evidence, the auditor reads it and judges, and you decide what the auditor flagged.

### Record: the script collects the evidence

`record.mjs` takes the session of the thread that `run.json` names as the test's `threadId`, and reads the harness's own log of that session. For a run that T3 Code did not launch, it takes the newest session whose first message asks for the test's drawing. The test is the session's first turn, from the task to the final reply. Every count and the duration cover that turn alone, and the follow-up turn is kept apart.

The script refuses, and writes nothing, in these cases. Tell the user of any one:

- **The wrong thread.** `run.json` names T3 Code as the harness and a `threadId`, and T3 Code holds no such thread or its store cannot be read. Correct the `threadId`. When you run a test again, write the new thread's id into `run.json` before you record.
- **The wrong session.** The session was not asked for this test's drawing. That holds for a log named with `--log` too.
- **Identity.** The session ran a model or effort other than the one `run.json` names, or `run.json` names none. That session is not this contestant's run: discard it.
- **A changed drawing.** The SVG on disk changed after the first turn ended. It is not the drawing the test produced.

When the session is another than the one `run.json` held, as after a rerun, the script removes the earlier session's audit from `run.json`: audit the new session.

The script marks each call that needs a close look: it may print file names, name a path outside the test's folder, reach the network, start another agent, or use a tool from outside the harness. A mark is a pointer and never a judgement. A `PROBLEM` line is something wrong with the session as a whole, such as a tool call made after the follow-up question, a message sent after the follow-up, or a later session that was asked for the same drawing while `run.json` names an earlier thread.

How much the record holds depends on the harness:

- **Claude Code**: every call with its input, its result and each picture it returned.
- **Codex**: the same. Here one call is a small program that can run several actions, such as two commands and an image view, and a slow command needs later calls that only wait for it. The log notes an action when it ends, with the time it started. The record uses that time to list each action under the call that started it, and it says which calls only waited and for which call. When two calls were running at that time, the log does not say which of them started the action, and the record has a `PROBLEM` line.
- **Antigravity**: the same, but it stamps a step when it starts, so `durationSec` stops at the start of the final reply, a few seconds short. It counts neither cache writes nor reasoning tokens, so those two stay `null`, and so does `costUsd` for a model that charges extra for cache writes.
- **Any other provider run through T3 Code**: read from T3 Code's own store, by the `threadId` in `run.json`. The store lists the actions that ran, each with its input and result as text, and not the calls behind them. That is a correct call count only for a provider whose calls each run one action, as Muse's do; it is why the harness's own log comes first. The store keeps no picture, only the path of each image a call viewed, and no trusted token count, so `tokens` and `costUsd` stay out.
- **A harness with no log the script can read**: pass the log with `--log` if its format matches one of the above. Otherwise the test cannot be audited: set `unaudited` in `run.json` to the reason.

Record measured numbers only, never an estimate.

### Audit: the auditor reads and judges

The auditor is always Claude Opus 5.5 at `high`, whatever model you are, so that every test is judged by the same reader. Each test gets its own fresh auditor session, so that no audit leans on another. Launch it with this task text and nothing added:

```
Read `AUDITOR.md` and audit this call record: `results/<model>__<effort>/audit/<test>.calls.txt`
```

- In T3 Code: `delegate_task` with the Claude provider, `target.model` `claude-opus-5-5` and the `high` effort option. Run it in the project's own checkout, not a worktree: `results/` is not in git, so a worktree does not have the record.
- Audits may all run in parallel.

The record is made to be read whole. Its text cuts the body of each SVG, and where a contestant writes a script again it shows the new lines and names the earlier call that holds the rest. `<test>.calls.json` keeps every line. One record can still be very long. The auditor reads each command and each result in full, but in the text of a long file that the contestant wrote it may search for the lines that touch files, modules, programs and the network. It then says so in the worksheet's `notes`. When you see that note, check the same lines yourself before you confirm the audit.

The auditor accounts for every call and writes the worksheet, `audit/<test>.audit.json`: the steps the contestant took, a line for each command that the contestant gave no label, an answer to each mark, a flag on each call that broke a rule, on `from-reference` the `method`, and a `caveat` when the contestant knowingly drew something other than what was asked. `AUDITOR.md` defines all of it. It checks its own worksheet with `audit.mjs` before it replies.

Never write or correct a worksheet yourself. When the check finds a problem that the auditor left, send the check's output to the same auditor session. `audit.mjs --write` refuses a worksheet that no auditor's session wrote.

### Confirm: you decide each flag

A flag is the auditor's finding. It counts only when you confirm it.

1. `node tools/audit.mjs results/<model>__<effort> <test>` prints the method, any caveat and notes, the auditor's answer to each mark, and each flag. A flag you have not decided comes with its call, and a long result is cut at 3,000 characters. `--call <n>` prints all that the record keeps of any call.
2. Read each flagged call against the rules in `AUDITOR.md` and decide:
   - `--confirm <call>` when the call broke the rule.
   - `--overrule <call> --why "<reason>"` when it did not. The flag stays in the worksheet and your reason beside it.
   - A decision holds for the flags of the call as they are. When the auditor changes a flag's rule or quote, or the test is recorded from another session, decide again.
3. Read the answers to the marks. When an answer is wrong, the call needs a flag: tell the auditor session, and decide the flag when it is in.
4. `--write` puts the outcome in `run.json`. It needs a decision on every flag. It checks that a session of Claude Opus 5.5 at `high` was started on this record, wrote the worksheet, and was at work when the worksheet was last written.

This eval has no passing status. The audit records what the contestant did and what went wrong:

- **A clean test** gets `audit` and `calls`, and on `from-reference` its `method`. Nothing says it passed.
- **`cheated`**, when you confirmed a flag. `audit.mjs` writes it from the flag: the call, the rule, the quoted text and what it revealed. The drawing stays in the report marked Cheated; rerun only when the user asks, raising `attempt`.
- **`caveat`**, when the contestant knowingly departed from the task. That is not cheating. The report shows it beside the drawing.
- **Not audited** is what the report shows for every test without `audit` in `run.json`. Set `unaudited` to the reason when you know it.

One check is neither the auditor's nor yours. **The drawing** must be an SVG drawing and not a wrapped picture: no `<image>` or `<foreignObject>`, no embedded raster or `data:` URI, nothing referenced outside the file, no script or event handler, and no entity or character code that hides one of these. `build-report.mjs` runs that check on every drawing and the report marks a failure; `node tools/check-svg.mjs <svg>` runs it on one file. A drawing that fails may hold a script, so the report shows it as a picture and offers no file of it. How the shapes came to be is the contestant's choice and never cheating: tracing the reference is allowed, with its own code or with a tool already installed.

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
      "unaudited": "Only when the test cannot be audited: the reason.",

      "date": "2026-12-03",
      "sessionId": "<the harness's id for the session>",
      "durationSec": 312,
      "toolCalls": 3,
      "compactions": 0,
      "explanation": "<the contestant's answer to the follow-up, word for word>",
      "tokens": { "input": 6, "cacheRead": 106496, "cacheWrite": 56828, "output": 2954, "reasoning": 589 },
      "costUsd": 0.2675,

      "audit": { "by": "Claude Opus 5.5 at high", "sessionId": "<the auditor's session>", "date": "2026-12-03" },
      "calls": [
        { "calls": "1", "did": "Wrote the SVG with one shell command" },
        { "calls": "2–3", "did": "Rendered it to a PNG and viewed the PNG" }
      ],
      "lines": [
        { "call": 2, "did": "Only for a command the contestant gave no label: what it did" }
      ],
      "method": "On from-reference only: traced or hand-drawn.",
      "cheated": "Only when you confirmed a flag: the call, the rule, the quoted text and what it revealed.",
      "caveat": "Only when the contestant knowingly departed from the task: how."
    },
    "from-reference": {}
  }
}
```

`from-reference` takes the same fields. Three hands write the file:

- **You** write the top-level fields and each test's `threadId` and `attempt`, and `unaudited` when it applies. `record.mjs` needs `model` and `effort` to be there.
- **`record.mjs`** writes `date` (the day the test started, on this machine's clock), `sessionId`, `durationSec` (wall time from the task arriving to the final reply), `toolCalls`, `compactions` (how often the harness replaced the earlier conversation with a summary during the test, because the context was full), `explanation`, `tokens` and `costUsd`. `usage.mjs` defines each token field in its header comment.
  - `toolCalls` counts the tool calls the contestant made during the test: each request to a tool is one call. A call that runs several actions is one call, and so is a call that only waits for a command. What each call ran is in the call record and in `calls`.
- **`audit.mjs --write`** writes `audit`, `calls`, `lines`, `method`, `cheated` and `caveat`, and removes `unaudited`.

`record.mjs` and `audit.mjs` each change only their own test's entry, so the two tests of one contestant may be recorded and audited at the same time.

`costUsd` is the API list price of the tokens, not what a subscription was charged, and it swings with the prompt cache: the first session in a while pays to write the harness's own system prompt into the cache, and later sessions read it at a fraction of the price. `tokens.output` is the steadier measure of how much work a contestant did.
