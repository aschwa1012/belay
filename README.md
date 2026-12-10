# belay

> **Windows only.** belay runs on Windows 10 and 11. It does not work on macOS or Linux yet.

belay runs Claude Code and Codex CLI sessions as worker processes on one machine. The orchestrator plans the work, and it is itself a Claude Code session. belay carries the plan out:

- it builds each task in its own git worktree;
- it has a second worker review the result;
- it sends refuted work back for fix rounds;
- it merges what holds into an integration branch, and checks the merged code again.

You watch the run and can step in at any point.

The name is the climbing sense: belay does not do the climbing. It holds the rope, keeps the record and catches the fall.

Status: **0.6.0, early.** belay is built and used by one developer. Spec keys, defaults and the store layout can still change between releases. Read [CHANGELOG.md](CHANGELOG.md) before you upgrade.

## What belay is not

- **Not a replacement for Claude Code's own subagents or agent teams.** For most single tasks those are simpler. belay works differently, and is not shown to be better: nothing has measured it against native Claude Code.
- **Not a sandbox.** A worker acts with your user's permissions. Its Edit and Write tools, and its shell commands, can write anywhere you can, including other tasks' trees and your main checkout. Worktrees and tool lists keep agents apart from each other. They do not contain them.
- **Not a service.** There is no daemon. belay runs while a run or a command runs, and stops when it ends.
- **Not an API client, unless you say so.** By default belay runs Claude Code on your subscription login. It does not pass API keys to the sessions it starts, and it refuses a worker that reports any API key source. To bill a run to an API key instead, start it with `belay run --allow-api-key` (or your own `BELAY_ALLOW_API_KEY=1`). A file cannot turn it on. belay says so when the run starts and shows the billing source in `belay status` and `belay agents`.

## Requirements

| What | Version |
|---|---|
| Windows | 10 or 11 |
| Node.js | 24.19.0 or later |
| Claude Code | 2.1.280 or later, logged in with a Claude subscription |
| git | on PATH |
| A project | a git repository with at least one commit |
| Codex CLI | optional; only for Codex workers |

belay also downloads one embedding model, about 252 MB, once per machine. A run does not start without it unless you tell it to run without memory search (see [Things that surprise a first user](#things-that-surprise-a-first-user)).

[INSTALL.md](INSTALL.md) has the install steps, with what each command prints.

## First run, in about five minutes

```powershell
npm install -g github:aschwa1012/belay#v0.6.0   # see INSTALL.md
cd C:\path\to\your-project                      # a git repository with a commit
belay init --gitignore                          # writes belay.config.json, creates .belay\, offers the model download
belay doctor                                    # should say "ready to run"
belay run --interactive
```

1. **`belay init`** writes `belay.config.json` with a notes project named after your git remote or folder, and creates `.belay\`.
   - In a terminal it asks whether to download the embedding model.
   - `--gitignore` adds `.belay/` to your `.gitignore`; without it belay only tells you the line to add.
   - Commit `belay.config.json`. Never commit `.belay\`.
2. **`belay doctor`** checks the config, the repository, Claude Code, the model and the store. Before the first run, its first line is one of:
   - `not set up here yet`;
   - `not ready to run`, naming what needs action;
   - `ready to run`.

   Once a store exists, it starts with the `config:` line instead. A missing Codex is listed but does not stop a run.
3. **`belay run --interactive`** needs no spec file and no copied prompt. It uses belay's own orchestrator instructions, which update when belay does. Claude Code opens in your console as the orchestrator.
   - If Claude Code asks whether to trust the folder, answer yes. Declining ends the run.
   - belay sends no first message. Type your brief: what to build and how to check it.
   - The orchestrator plans the run with you, then creates tasks. By default, each task goes through these steps:
     - a builder makes it in its own worktree;
     - a separate reviewer reviews it;
     - if the review refutes it, the builder fixes it and the same reviewer checks the fix;
     - it is merged once the review holds.
   - Tasks with no dependency between them build at the same time, up to ten at once.
4. **Watch it.** A band above the prompt shows the run. Type **`/orch`** (or press the band's `▸ panel`) to open the side panel. It shows each agent's state, model, task, context size and cost, what belay is doing, and the run's notices. From a second terminal in the project you can use `belay agents`, `belay notices`, `belay status` and `belay tasks`.
5. **Finish.** When the work is done, the orchestrator tells you what merged and gives the command that lands it. Ask it for the closing report before you quit if you have not seen it. belay's own exit text does not repeat it.
6. **Quit** Claude Code with `/exit`, which ends the run. belay then:
   - stops the workers;
   - may run a short memory clean-up job;
   - removes the worktrees it no longer needs;
   - prints a receipt that ends with the path of `run.json`.

   belay prints a line when the tree clean-up starts. It can take a while, so wait for the receipt.

**Where the result is.** Merged work is on the branch `belay/integrate/<run-id>` in your repository. Nothing is merged into your own branch unless you ask. To land it, on your branch:

```powershell
git merge --ff-only belay/integrate/<run-id>
```

If that refuses because your branch has moved, `git merge belay/integrate/<run-id>` makes a merge that belay has not checked. In an interactive run, the run id is in the line `belay run <run-id> (interactive)` and in the receipt. `belay notices` shows the merges a run made.

## Running headless

A headless run has no chat. The orchestrator works from a brief you write in a file, and the run ends when the orchestrator ends it, when a time bound you set runs out, or when an orchestrator turn that never ends has produced no output for `silent_after_ms` (default 5 minutes of awake time) and nothing else holds the run (a worker mid-turn, or a notice belay is still waiting on, up to `mcp_tool_timeout_ms` each, default 2 minutes). That ends the run with exit 1.

1. Run `belay init --spec`. It writes `belay-spec.json` with `"worktree": "."` and `"mode": "interactive"`.
2. Make it headless:
   - remove the `"mode"` line (headless is the default);
   - add `"brief_file": "brief.md"`;
   - write the task, and how to check it, in `brief.md`.

   A headless spec with neither `brief_file` nor `prompt_file` is refused. Commit the spec and the brief.
3. Add a limit if you want one:
   - **`"timeout_ms"`** is the run's time bound in milliseconds. The default is 0, no bound.
     - In a run with a plan, the orchestrator is told once when 80% of the bound has passed.
     - At the bound, belay closes the orchestrator's input and ends the run.
     - A paused run's clock stops.
     - An interactive spec refuses this key.
   - **`"budget_usd"`** is a spend limit in dollars at API rates.
     - At 90% of the limit, belay pauses the run: its workers are parked and the plan starts no new step. The run is not stopped.
     - Resume it with `belay resume <run-id> --budget <usd>` (a higher limit) or `--over-budget`.
     - A headless orchestrator's spend counts toward the limit; an interactive one's does not.
     - Codex turns report no dollars, so they count as unknown.
4. Run `belay run belay-spec.json`.

**While it runs, the console stays quiet.** With a budget set, the first line is a note about Codex and budgets, whether or not the run uses Codex. belay prints no run id at the start: during the run, `belay status` shows it on its `run:` line, and `belay stop <run-id>` stops the run early.

**At the end**, belay prints its receipt, which starts with `run_id: <run-id>`. The orchestrator's closing report, with the command that lands the work, is in its transcript. Read it with `belay transcript <run-id>`.

## What a run costs, and how workers are sized

A run spends your Claude subscription usage, or, if you start it with `--allow-api-key`, bills your API key (the costs shown are then real dollars). Every worker is a full Claude Code session, so the number of workers drives most of the cost.

- **Default models.** The orchestrator runs Opus 5.5. Coders and testers run Sonnet 5.5. Reviewers and researchers run Opus 5.5 at effort high. Change them per agent type with `belay settings agents.<type>.model <id>` and `agents.<type>.effort <level>`.
- **Default plan.** Each piece of work gets its own builder and its own reviewer, and up to 10 builds run at once. Use `"max_parallel_builds"` in a spec to change the limit; on a small or busy machine, try 4.
- **Other shapes the plan supports.** Tell the orchestrator in the brief which one fits:
  - several tasks can share one builder or one reviewer, with a `share` label;
  - a step can name a worker that already exists;
  - a plan's review step can list up to four reviewers;
  - trivial work can be done with no plan at all.

  Before it creates a batch, the orchestrator can preview how many workers that batch would start.
- **What you see.** Costs are estimates at API rates, not a bill. They appear per agent in the panel and in `belay agents`, and per run in `belay receipts <run-id>`. An interactive orchestrator's own figure is estimated from its transcript.
- **A limit.** There is no spend limit unless you set one, with `"budget_usd"` in the run spec or `run.budget_usd` in `belay.config.json`. A run pauses at 90% of its limit. An interactive orchestrator's estimated spend is not counted.
- **At close.** If the run left notes pending, or notes that match or replace others, a Haiku job (at most $0.10 and 300 s) proposes what to do with them. Notes reported wrong wait for the archive review, which does not run at close unless you turn it on.

## Things that surprise a first user

- **Builders do not start in the worktree.** A Claude Code builder's session starts in a folder of its own, `.belay\workers\<id>\home`. The folder that holds the run's worktrees is added to the session, and the builder works in its task's worktree by absolute path. Git hooks and git config in the worktree still apply to its commits.
- **`/model` and `/effort` are checked at the first reply only.**
  - A `/model` typed before the orchestrator's first reply is recorded, and the run still ends normally.
  - If you started the run with an effort (`--effort` or `agents.orchestrator.effort`), an `/effort` change before the first reply makes the run end as failed.
  - Nothing after the first reply is checked.
- **Permission mode.** belay starts the orchestrator and every worker in Claude Code's `auto` permission mode. If Claude Code gives the orchestrator another mode, belay ends the session and says which mode it got.
- **Claude Code version.** Below 2.1.280, the session is ended at or soon after your first message. Check with `claude --version` and update Claude Code first.
- **Uncommitted changes are not in the workers' trees.** Each task's worktree is cut from your last commit. Commit what the workers should see before you start.
- **Your own Claude Code setup is off inside a run.** The orchestrator and workers run with belay's tools and belay's one MCP server. They do not get your settings, plugins, skills, other MCP servers, global `CLAUDE.md` or auto memory. The orchestrator can also message other Claude sessions on this machine (`SendMessage`, `ListAgents`). Your project's own `CLAUDE.md` and `CLAUDE.local.md` are passed in, as they are on disk when the run starts.
- **The embedding model.** A run warms the model before anything starts, and refuses to start if it cannot load it, even with notes off. `belay embedder fetch` downloads it. To start without it, use `belay settings memory.on_embedder_failure keyword` (keyword search only) or `off` (no memory).
- **Notes are on.** Workers hand back short notes for later runs of the same project. `belay settings memory.notes false` turns them off.
- **belay makes files and branches beside your project:**
  - a `<project>.worktrees\` folder next to the project folder, which can stay behind empty;
  - `belay/<task>` and `belay/integrate/<run-id>` branches;
  - `.belay\` inside the project;
  - run files in `%TEMP%\belay-run\<run-id>\`.

  At the end of a run, belay removes the finished worktrees and keeps every branch. At the start of a run, it removes the finished worktrees earlier runs left behind. Set `"keep_task_worktrees": true` in a spec to keep them. Work that landed some other way, such as a squash pull request, reads as not merged unless you name a ref you keep current: `"landed_on": "origin/main"` in the spec, `run.landed_on` in `belay.config.json`, or `belay worktree prune --landed-on origin/main`. belay never fetches it. The checks lean toward "not landed", with one exception: the merge check runs the merge drivers your repository's config names, so a driver such as `merge=ours` can make it read a change as landed that the ref overrode.
- **Commit attribution lines fail a task.** A worker's commit with a `Co-Authored-By` or "Generated with Claude Code" line fails that task's check. Set `"allow_commit_attribution": true` to allow them.
- **Checks run without a shell.**
  - `npm` and `npx` start only when npm is installed beside the Node that runs belay, as the standard Node.js installer does.
  - Pipes, `&&` and other `.cmd` tools do not work.
  - A test command such as `node --test` always starts.
- **Ctrl-C during the close** cuts the clean-up stages short.

## Codex support

Codex CLI workers are supported, with limits:

- The orchestrator can spawn a Codex worker. A plan's build or review step can name the Codex substrate.
- A builder or reviewer shared by several tasks must be Claude Code.
- Codex workers cannot be interrupted or paused. Stop them and restart them instead.
- belay's push, stash, kill-by-name and drive-root `/tmp` refusals apply only to Claude Code workers.
- Codex reports no dollars, so its cost shows as $0 and a budget cannot limit a Codex-only run. Its model and effort are not recorded. Its token counts across resumed turns may be counted twice; this is not verified.
- The one-writer-per-tree rule covers Claude Code workers only, so a Codex worker can be given a task in a tree another worker is using.
- A Codex worker whose working folder is the project root can write the project's `.belay` folder. Give Codex workers a task tree.
- A fix for a merge conflict or a failed merge check in Codex work goes to a Claude Code coder.
- belay finds Codex through `BELAY_CODEX_EXE`, then `codex_exe` in `belay.config.json`, then `codex` on PATH.

Codex support has had far less use than Claude Code support.

## Known gaps

The full list is in the release notes. The ones most likely to matter:

- **Keep the machine awake for long runs.** The silent-worker, stall and orchestrator-silence checks count only awake time, and a busy worker keeps its lease through a sleep. The run's time limit, the merge check budget and a few internal wait bounds still run on the clock, so a sleep may count against them.
- **A worker waiting on its own background command looks idle** to the stall check and the idle close.
- **`belay worktree prune` only recognises work merged into a branch the run merged into (its integration branch, or yours), or landed on the ref you name with `landed_on`.** Work that landed another way, such as a squash pull request with no `landed_on` set, is kept; `belay worktree remove <task-id>` removes it.
- **A worker's writes are not fenced to its tree.** That covers Edit, Write and shell commands.
- **Merges run one at a time.** All the check commands of a merge you or the orchestrator make share a 540-second budget, so keep checks short. A merge the run's plan makes gets the sum of its commands' own time-outs instead, at most 6 hours.
- **A merge made by hand is accepted for unreviewed or refuted work.** `belay worktree merge` is your override: it prints the review state it merged over (held, refuted by which worker, not reviewed, or not yet decided; also `review_at_merge` in `--json`) and that the run's merge checks were not run, but it does not refuse.
- **Read the last merge's result before you land.** A headless run that ends with failing merged code exits 0 and prints nothing about it. A merge made with `evaluate: false` and a check of its own lifts a red-head halt; the done wake and the closing report then say which earlier check was not re-run, and the "needs a look" line still reads the head as red.
- **The rule that a worker is refused the review of work it wrote has holes:**
  - two reviewers in one tree;
  - a shared reviewer writing while a fix runs in that tree;
  - a reviewer editing after it hands back;
  - review leases that end with no comparison.

  For work that matters, read the merged diff before you land it.
- **belay can refuse a re-review because it could not read the reviewer's tree.** The refusal names the cause:
  - a `git stash` in the repository during the review;
  - a flagged file;
  - more than 100 uncommitted paths in the reviewer's tree;
  - a 20-second time-out.

  Do not stash in the project during a run.
- **A run with `"policy": null` gets no stall wake.**
- **Starting a run again with the same run id** is refused once that run has ended or holds tasks. `--continue` starts it anyway, and then the first launch's `run.json` is overwritten and the new orchestrator is not told what the run holds.
- **A large run's task list can pass Claude Code's size limit for one tool answer.**
- **A merge can run with no checks** when the run sets no `merge_checks` and its tasks name no acceptance commands. Set `merge_checks` in the run spec, or as `run.merge_checks` in `belay.config.json`.
- **A crashed run leaves its worktrees**, and reads "never ended" in status, until the next `belay run` in that project, which cleans up its trees and records its end once it can prove the run's processes are gone. `belay worktree prune --yes` removes the trees sooner.
- **An old run cannot be resumed with its orchestrator's conversation.** Start a new run. Its branches and kept worktrees stay.
- **belay reports commits that break a convention, but does not enforce one.** It reports long subjects and missing bodies. Spell your convention out in the brief.
- **After you quit, belay's exit text does not say what merged or give the land command.** It prints what the run cost and, when something needs it, a "needs a look" line. For the rest use the orchestrator's closing report (`belay transcript <run-id>` for a headless run) and `belay receipts <run-id>`.
- **Windows only.**

## Commands

`belay --help` lists every command with its mode:

- **R** only reads. It changes nothing in your project or store, and reads a temporary copy of the store. A few R commands have options that do more, and `--help` names them.
- **W** writes the store or a file.
- **C** controls a live run.

The commands a first run needs:

| Command | What it does |
|---|---|
| `init [--spec] [--gitignore] [--fetch\|--no-fetch]` | Write `belay.config.json` and create the data folder |
| `doctor [--fix]` | Check what a run needs; `--fix` only creates a missing data folder |
| `run [<spec.json>] [--interactive] [--continue] [--effort <level>]` | Start a run |
| `status`, `agents`, `tasks`, `notices` | What is running, what it costs, what happened |
| `receipts [run-id]` | Per-agent model, tokens, cost, tool calls and checks for a run, and what each Claude Code worker's session had (tools, servers, plugins, first-call size) |
| `transcript [run-id]` | A headless orchestrator's stream, readable, with its closing report |
| `stop <run-id>` | Stop a live run and its workers |
| `pause` / `resume <worker-id\|run-id>` | Park a worker or a whole run, and bring it back |
| `message <worker-id> <text>` | Send a worker a turn |
| `settings [<key> [<value>]]` | Model, effort, memory and panel defaults, written to `belay.config.json` |
| `prompt [--interactive\|--headless] [--out <file> [--force]]` | Print or copy the orchestrator instructions belay ships |
| `embedder fetch\|verify` | Download or re-check the embedding model |
| `worktree prune [--run <id>] [--landed-on <ref>] [--yes] [--drop-pins]` | Remove worktrees of runs that are gone; a dry run without `--yes` |

## How this repository is built

belay is built with AI coding agents, mainly Claude Code, working as builders and reviewers, with a person deciding what is built and what ships. Each commit on `main` is one reviewed change.

Releases 0.1.0 to 0.4.0 were first published with one commit per agent step. In November 2026 that history was consolidated to one commit per reviewed change, keeping each change's real date and author and leaving the files of every release unchanged.

## Contributing

Issues and pull requests are welcome. Clone the repository and run `npm install` (Windows, Node 24.19.0 or later).

- `npm test` runs the unit, conformance and budget suites against fake Claude Code and Codex executables, so it spends nothing. CI runs it on a Windows runner for every pull request.
- One integration test launches a real Claude Code worker and costs tokens. It runs only on its own, and `npm test` refuses to start while `BELAY_REAL` is set. In PowerShell: `$env:BELAY_REAL = '1'; node --test tests/run/integration.test.cjs`.
- Some timing tests are sensitive to machine load. If one fails, run it again on its own before you report it.
- `npm run test:stall` runs phase 1 with random, seeded delays on child process starts and file writes, renames and removals, to find tests that assume such a step is instant. It prints `stall run: seed N` first and, for each failing test file, the stalls recorded for it (each with its time) and the command that repeats that file with the same seed; a failing file with no stall recorded is listed apart as not a stall finding. It prints what the run injected (`N processes, M calls, K stalls`) and fails, in the nightly mode too, when no test process installed the stalls or a run of many calls drew none. The repeat draws the same stalls only when the test's calls come in the same order. Only the test files' own processes are delayed, not the processes they start, nor a test run that a test starts itself. `BELAY_TEST_STALL_SEED`, `BELAY_TEST_STALL_P` (default 0.01), `BELAY_TEST_STALL_MS` (default 200-1500) and `BELAY_TEST_STALL_GAP` (the fewest calls between two stalls in one process, default 200) set it. The Stall run workflow does this nightly with p 0.05, reports failing tests without failing the job, and is never a required check.

Keep files under 500 lines. Back every performance or behaviour claim with the command, its exit code and its timing.

## License

MIT. See [LICENSE](LICENSE).
