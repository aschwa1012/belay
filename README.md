# belay

belay runs a team of Claude Code and Codex CLI sessions on your machine, with one Claude session in charge and you watching.

You tell one orchestrating Claude session what to build. It plans the work with you and hands each task to a Claude Code or Codex worker in its own git worktree. A second worker reviews the result, and refuted work goes back for a fix. What holds is merged into an integration branch, where its checks run again. You watch every agent and can step in at any point.

**The plan runs itself.** The orchestrator declares the tasks once, and belay's plan says what happens to each. belay then carries out every step between: it starts the workers, starts each review, sends refuted work back, merges what holds and starts the tasks that were waiting on it. Those steps are not re-decided by a model each time, so they do not wait for the orchestrator. The orchestrator is woken only when something needs a decision.

**Workers leave notes for the next run.** A worker hands back short facts it learned that the code and docs do not say: a trap in the build, a gotcha, a decision and its reason. Later workers on the same project get the few that match their task.

Nothing stays running when no run is. belay records each agent's tokens, estimated cost and checks.

belay is for developers who use Claude Code on Windows with a Claude subscription and want to hand it work that spans many tasks. What it adds: each worker is a separate Claude Code or Codex process that you can see, message and stop; each task gets its own git worktree, a reviewer and merge checks; and every run leaves receipts.

The name is the climbing sense: belay does not do the climbing. It holds the rope, keeps the record and catches the fall.

## What a run looks like

In your project, start an interactive run:

```powershell
belay run --interactive
```

belay prints the run id and hands the console to Claude Code:

```
belay: no spec: belay's defaults for C:/path/to/your-project
belay run <run-id> (interactive)
Type your first message once Claude Code opens; belay passes no prompt.
If Claude Code asks whether to trust this folder, answer yes: declining ends the run.
Type /exit in Claude Code when you are finished: that ends the run.
```

Claude Code opens as the orchestrator, with belay's own instructions. You type a brief: what to build and how to check it. The orchestrator plans the run with you, then creates the tasks. By default each task goes through these steps:

- a builder makes it in its own worktree;
- a separate reviewer reviews it;
- if the review refutes it, the builder fixes it and the same reviewer checks the fix;
- it is merged once the review holds, and its checks run again on the merged code.

Tasks with no dependency between them build at the same time, up to ten at once.

While it runs, a band above the prompt shows the run. Type **`/orch`** (or press the band's `▸ panel`) to open the side panel: each agent's state, model, task, context size and cost, what belay is doing, and the run's notices. From a second terminal in the project, `belay agents`, `belay tasks`, `belay notices` and `belay status` show the same run.

When the work is done, the orchestrator tells you what merged and gives the command that lands it. Quit with `/exit`. belay stops the workers, removes the worktrees it no longer needs, and prints a receipt with what the run cost and the path of its `run.json`. The merged work is on the branch `belay/integrate/<run-id>`. Nothing is merged into your own branch unless you ask. To land it, on your branch:

```powershell
git merge --ff-only belay/integrate/<run-id>
```

In an interactive run, the run id is in the line `belay run <run-id> (interactive)` and in the receipt. `belay notices` shows the merges a run made.

## A plan that runs itself

The orchestrator declares the tasks once, with what depends on what. belay's default plan says what happens to each: a coder builds it, a reviewer reviews it, the builder fixes what the review refutes, and the work is merged when the review holds. The orchestrator can change the plan for a run or a task. belay then carries it out step by step:

- it starts a builder in the task's own worktree once everything the task depends on is done and merged;
- when the builder hands back, it starts the review;
- when the review refutes the work, it sends the findings back to the same builder and, once the fix is done, to the same reviewer, up to the fix-round limit (two rounds per task by default);
- when the review holds, it merges the work into `belay/integrate/<run-id>` and runs the checks again on the merged code;
- a task that depends on merged work gets a worktree cut from that branch, so the work it builds on is already there;
- when a review holds with should-fix findings, it makes a follow-up task once the work has merged, that the plan builds, reviews and merges the same way;
- if a worker the plan gave a task dies, belay restarts it once.

These steps are carried out by belay, not re-decided by a model each time, and none of them wakes the orchestrator. It is woken when something needs a decision, for example: the fix-round limit is reached, a merge conflict outlasts its own bound, a step failed, a review cannot be taken (for example, the reviewer would be judging its own work), a merge's checks did not finish, a restarted worker dies or goes silent again, you stop a worker by hand, a worker escalates, the run pauses on its budget, or 80% of a headless run's time bound has passed. It is also told, with nothing halted, when a task's work changes instruction files such as `CLAUDE.md`. It is woken once more when the work is done: every task merged and the merged code's checks passing.

An example. Your brief asks for an API endpoint and a settings page that calls it. The orchestrator creates two tasks; the page depends on the endpoint. belay starts a coder on the endpoint, then a reviewer. The review refutes it, so belay sends the findings back to that coder, then the fix back to that reviewer. The review holds, belay merges the endpoint and runs the checks, and only then cuts the page's worktree from the merged branch and starts its coder. None of those steps wakes the orchestrator: unless something needs a decision, its next wake is the one that says both are merged.

Every work task takes belay's default plan unless the orchestrator gives it another. The fixes, reviews and follow-ups belay makes for a task are steps of that task's plan, not planned separately. A brief can ask for another shape, and the orchestrator can take any step by hand.

## Notes: what one run learns, the next run gets

A note is a short fact a worker learned that the code, the tests and the docs do not tell: a trap in the build, a gotcha in a tool, a decision and its reason. Each worker is asked for notes when it hands back its work; most hand-backs have none, and that is the expected answer.

- **Later workers get the ones that match.** When a worker starts a task, belay gives it up to five notes whose text matches the task closely, each marked verified or unverified. A worker can also search the notes during its task.
- **A reviewer confirms or refutes them.** The reviewer of the task that wrote a note judges it against quotes belay checks. A confirmed note is marked verified. A refuted note, or one a later worker reports wrong, is held back from later workers (up to a per-run limit) until it is settled: by the archive review, or by you with `belay memory held`.
- **You can see and change them.** `belay memory list`, `search` and `show` read the notes. `belay memory report` holds one back as wrong, `belay memory held settle <id> --archive --reason <text>` takes it out of use, and `belay memory archive purge` deletes archived notes. `belay memory held settle <id> --orchestrator` lets the running orchestrator decide one held note; `belay memory held` shows what it decided and why, and `belay memory held undo <id>` takes that back.
- **Retrieved, not loaded wholesale.** Notes are a retrieval memory: each note is embedded with a local model, and search is hybrid, combining embedding similarity with keyword match. A worker gets only the few notes that match its task.
- **They stay on your machine.** Notes live in the project's own store in `.belay\` and are embedded and searched locally. They leave the machine only inside the Claude Code or Codex sessions belay runs that read them: workers, the orchestrator and belay's own note jobs.

Notes are on by default, for a project name `belay init` takes from your git remote or folder. `belay settings memory.notes false` turns them off.

## Install and first run

belay runs on **Windows 10 and 11 only**. It runs Claude Code on your **Claude subscription** login by default; a run bills an API key only when you start it with `belay run --allow-api-key` (or your own `BELAY_ALLOW_API_KEY=1`) ([INSTALL.md](INSTALL.md) says what that changes). The interactive orchestrator is your own session: if your Claude Code settings name an API key, it uses that key.

| What | Version |
|---|---|
| Windows | 10 or 11 |
| Node.js | 24.19.0 or later |
| Claude Code | 2.1.354 or later, logged in with a Claude subscription |
| git | on PATH |
| A project | a git repository with at least one commit |
| Codex CLI | optional; only for Codex workers |

belay also uses one embedding model, about 252 MB, downloaded once per machine, for searching notes. A run with notes on (the default) needs it; `belay init` offers the download and `belay doctor` checks it.

npm 12 installs from GitHub only with `--allow-git=root`; npm 11 accepts the same line.

```powershell
npm install -g --allow-git=root github:aschwa1012/belay#v0.7.0
cd C:\path\to\your-project                      # a git repository with a commit
belay init --gitignore                          # writes belay.config.json, creates .belay\, offers the model download
belay doctor                                    # should say "ready to run"
belay run --interactive
```

1. **`belay init`** writes `belay.config.json` with a notes project named after your git remote or folder, and creates `.belay\`. In a terminal it asks whether to download the embedding model. `--gitignore` adds `.belay/` to your `.gitignore`. Commit `belay.config.json` and `.gitignore` before your first run; never commit `.belay\`.
2. **`belay doctor`** checks Node.js, the config, the repository, Claude Code, the model and the store. Before the first run it says `ready to run`, or `not ready to run` and names what needs action. A missing Codex is listed but does not stop a run.
3. **`belay run --interactive`** needs no spec file and no copied prompt. Use a repository you are happy for agents to change, and commit what the workers should see first: each task's worktree is cut from your last commit.

[INSTALL.md](INSTALL.md) is the full guide, with what each command prints, updating, uninstalling and troubleshooting. Read [CHANGELOG.md](CHANGELOG.md) before you upgrade.

## What you can do with it

- **Interactive runs.** Plan with the orchestrator in your console, then watch it work. `belay run --interactive` uses belay's own orchestrator instructions, which update when belay does.
- **Headless runs.** Write the task and how to check it in a brief file, name it as `brief_file` in a `belay-spec.json`, and start `belay run belay-spec.json`. `belay init --spec` writes a starter spec: remove its `"mode"` line, since headless is the default. `timeout_ms` bounds the run's time, and `budget_usd` pauses the run near a spend limit. [INSTALL.md](INSTALL.md) has the steps.
- **Carrying a run on.** A run that crashed, was stopped or hit a usage limit can go on, with its tasks, reviews and branches: `belay run --interactive --continue <run-id>`, or `belay run belay-spec.json --continue <run-id>` for a headless one. `belay status` names the last run. A new orchestrator takes over; the old conversation does not come back.
- **A plan that runs itself.** The orchestrator declares the tasks once, and belay's plan builds, reviews, fixes, merges and checks each task, and starts the tasks waiting on it, without a model deciding each step. The orchestrator is woken only for a decision ([above](#a-plan-that-runs-itself)).
- **Plans with reviews and checks.** Each piece of work gets its own builder and its own reviewer by default. Tell the orchestrator in the brief when another shape fits: several tasks can share one builder or one reviewer, a step can name a worker that already exists, a review step can list up to four reviewers, a build or review step can name its worker's model and effort, and trivial work can be done with no plan at all. The orchestrator's task list stays compact on a large run: a finished task that needs nothing more is one short row. Before it creates a batch, the orchestrator can preview how many workers that batch would start. `merge_checks` names the commands that check the merged code. `max_parallel_builds` changes how many builds run at once; on a small or busy machine, try 4.
- **Claude Code and Codex workers.** The orchestrator can spawn a Codex CLI worker, and a plan's build or review step can name the Codex substrate. belay finds Codex through `BELAY_CODEX_EXE`, then `codex_exe` in `belay.config.json`, then `codex` on PATH.
- **Your own Claude Code setup.** The orchestrator and the Claude Code workers launch on your settings, plugins, skills, hooks, MCP servers and instruction files. `belay settings worker_surface locked` gives them only belay's tools instead ([below](#your-own-claude-code-setup-in-a-run)).
- **Notes.** Workers hand back short facts the code and docs do not tell; later workers on the same project get the few that match their task, marked verified or not, and can search the rest. Notes are kept in the project's store on your machine. `belay memory` reads and manages them; `belay settings memory.notes false` turns them off ([above](#notes-what-one-run-learns-the-next-run-gets)).
- **Watching and stepping in.** The panel, `belay agents`, `belay tasks`, `belay notices` and `belay status` show the run. `belay message` sends a worker a turn, `belay pause` and `belay resume` park and bring back a worker or a whole run, `belay take-control` moves a task to you, and `belay stop` ends a run and its workers.
- **Cost and receipts.** The panel and `belay agents` show each agent's estimated cost at API rates; `belay receipts <run-id>` gives each agent's model, turns, tokens, cost, tool calls and checks, and what each Claude Code worker's session had (tools, servers, plugins, the size of its first call). A run pauses once the cost of its finished turns reaches 90% of a `budget_usd` limit, and `belay resume <run-id> --budget <usd>` continues it; a headless run with nothing left to do ends instead.
- **Per-agent models.** The orchestrator runs Opus 5.6 and coders and testers Sonnet 5.6, at effort medium; reviewers and researchers run Opus 5.6 at effort high. An interactive orchestrator keeps your own effort level unless you give it one. Change them with `belay settings agents.<type>.model <id>` and `agents.<type>.effort <level>`.
- **Your keys stay in your shell.** Agents get only a short list of your shell's variables, and the checks and git hooks belay runs get none whose names look like secrets (`..._KEY`, `..._TOKEN`, `..._PASSWORD` and the like). If your tests or an MCP server need one, name it: `belay settings pass_env STRIPE_TEST_KEY,GITHUB_PAT`. Every worker can then read it. belay tells you at the start of a run when the project's files or your MCP servers name one it held back.
- **Clean-up of worktrees.** At the end of a run belay removes the finished worktrees and keeps every branch. The next run removes the finished worktrees a crashed run left. `belay worktree prune` lists the trees of runs that are gone, and `--yes` removes them. Name a branch you land on, such as `origin/main`, with `landed_on` (or `--landed-on`), and work that landed there by a squash pull request is recognised too.

## Your own Claude Code setup in a run

Each agent of a run launches on the run's worker surface, `pass` (the default) or `locked`. Set it with `worker_surface` in `belay.config.json`, at the top level or per agent type as `agents.<type>.worker_surface`; the orchestrator's is `agents.orchestrator.worker_surface`.

- `locked`: the agent sees only the tools, instructions and settings belay gives it. None of your settings, plugins, skills, other MCP servers, account connectors, global `CLAUDE.md` or auto memory. Your project's own `CLAUDE.md` and `CLAUDE.local.md` are passed in as they were when the run started.
- `pass`: the agent runs on your own Claude Code setup (settings, plugins, skills, hooks, MCP servers, built-in tools). It loads your instruction files itself, as your own session does: a worker in the tree of its first task, where it stays while it works later tasks in other trees. Reviewers, and any worker started on a review task, read only your user-level settings, and get the project's `CLAUDE.md` as it was when the run started, so nothing from the tree they judge loads. Codex workers and belay's stage jobs always launch locked.

What you can change for pass-mode agents:

- `workers.allow_subagents`: `true` lets workers use the tools that start agents or message other sessions. Without it they are left out. An orchestrator in pass mode keeps them. It also lets a Claude Code worker's shell start its own `claude` or `codex` session, which belay otherwise blocks.
- `agents.<type>.deny_tools`: built-in tools a worker type leaves out. A researcher leaves out `Edit`, `Write` and `NotebookEdit` unless you change it. (`agents.<type>.tools` counts for locked workers only.)
- `workers.exclude`, and `agents.<type>.exclude`, which adds to it: lists of `tools`, `mcp_servers`, `plugins` and `instructions` to leave out. An excluded MCP server is not started.
- `workers.connectors`: the claude.ai account connectors a worker may have, by name; none unless you name them. `agents.<type>.connectors` replaces that list for one type, and a spawn can only narrow it. The headless orchestrator reads only `agents.orchestrator.connectors`. An interactive orchestrator in pass mode keeps your connectors: it is your own session.

```json
{
  "workers": {
    "exclude": { "mcp_servers": ["my-local-db"], "plugins": ["noisy-plugin"] },
    "connectors": ["Gmail"]
  },
  "agents": { "reviewer": { "worker_surface": "locked" } }
}
```

`belay settings` lists every setting with its value, where it was set and the values it allows (`belay settings --json` adds what each one means); `belay settings <key> <value>` changes one. What each session really had is in `belay receipts` (workers) and in the run's `orchestrator.surface_record` (orchestrator). The limits are in [docs/known-limits.md](docs/known-limits.md).

## How it works

- belay is the parent process of the orchestrator and of every worker it runs, so it sees each one exit.
- Runs, tasks, leases, reviews, merges and notes live in one SQLite store in the project's `.belay\` folder. The orchestrator reaches it through belay's MCP server; you reach it through the `belay` command.
- There is no daemon. A process becomes the store's owner when a run or a write needs one, and stops when its last client leaves. A read command starts no process and changes nothing.
- Whether each agent is alive, stalled or gone is derived from facts belay can check (process exit, process ids, the age of the last event), never from what a model says.

The full contract is in [src/core/api.md](src/core/api.md).

## Commands

`belay --help` lists every command with its mode: **R** only reads: it changes nothing in your project or store, and reads a temporary copy of the store (a few R commands have options that do more, and `--help` names them). **W** writes the store or a file, **C** controls a live run.

| Command | What it does |
|---|---|
| `init [--spec] [--gitignore] [--fetch\|--no-fetch]` | Write `belay.config.json` and create the data folder |
| `doctor [--fix]` | Check what a run needs; `--fix` only creates a missing data folder |
| `run [<spec.json>] [--interactive] [--continue <run-id>] [--allow-api-key] [--effort <level>]` | Start a run; `--continue` carries on one that ended, `--allow-api-key` bills an API key |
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

## Documentation

- [INSTALL.md](INSTALL.md): install, first run, headless runs, updating, uninstalling, troubleshooting.
- [Known limits](docs/known-limits.md): what belay does not do, or does only in part, and what to do about it.
- [CHANGELOG.md](CHANGELOG.md): what each release changes.
- [src/core/api.md](src/core/api.md): the core contract.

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
