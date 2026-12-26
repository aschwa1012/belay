# Installing belay

> **Windows only.** Everything below assumes Windows 10 or 11 and Windows PowerShell. belay does not work on macOS or Linux yet.

The steps below start from a clean Windows machine. Each one says what a good result looks like. Paths in the sample output are examples.

## 1. Node.js 24.19.0 or later

Install Node.js 24 from [nodejs.org](https://nodejs.org), then open a new terminal:

```powershell
node --version
```

It must print `v24.19.0` or later. belay needs that version, and it uses Node's built-in SQLite (`node:sqlite`).

## 2. git

Install [Git for Windows](https://git-scm.com/download/win), then:

```powershell
git --version
```

Any current version will do. belay uses git to make a worktree and a branch for each task, and to merge them. It runs git with long paths on, so deep folders work.

Commits need a name and an email. If you have never set them, run `git config --global user.name "Your Name"` and `git config --global user.email "you@example.com"`.

## 3. Claude Code 2.1.354 or later, logged in

Install Claude Code and sign in with your Claude subscription, as [its documentation](https://code.claude.com/docs) describes. Then:

```powershell
claude --version
```

It must print `2.1.354` or later. A session that reports an older version is stopped.

belay runs on your subscription by default. It does not pass `ANTHROPIC_API_KEY` or similar variables to the sessions it starts, and it refuses a worker or a headless orchestrator that reports any API key source. An interactive orchestrator in pass mode (the default: launched on your own Claude Code setup; see docs/known-limits.md) is your own session and is not checked: a key set in your settings is not refused. To run on an API key instead, start the run with `belay run --allow-api-key`, or with your own `BELAY_ALLOW_API_KEY=1` in the shell that starts it. A config file or a run spec cannot turn it on, a worker cannot either, and a run that already bills a key does not pass it on. belay then passes `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` from your environment to its Claude Code sessions, says so on one line at the start, accepts a session billed to a key, and records the source for each worker and the orchestrator (`belay agents` and `belay status` show it). The key is then in every worker's shell environment, and the costs belay shows are real dollars. Codex is not covered.

belay starts every session in Claude Code's `auto` permission mode. A worker that gets `default` instead is accepted. In `belay run --interactive` you can use manual, plan or accept-edits mode too. Claude Code then asks you before each belay tool you have not allowed, so the run waits for your answers until you go back to auto with Shift+Tab. Claude Code opens in manual mode by itself when a setting or the model rules out `auto`.

## 4. Install belay

Nothing is on the npm registry yet. Install from GitHub:

```powershell
npm install -g --allow-git=root github:aschwa1012/belay#v0.7.0
```

npm 12 refuses to install from git without `--allow-git=root` (`EALLOWGIT`); npm 11 accepts the same line. The flag applies to this command only. It lets npm fetch the package you name from git, and still refuses any dependency that comes from git. npm also warns about install scripts of `onnxruntime-node` and `protobufjs`: belay works without them, so there is nothing to allow.

This installs the package `@aschwa1012/belay` and puts `belay` on your PATH. It has one optional dependency, `@huggingface/transformers` 4.3.0, which runs the embedding model. Do not install with `--omit=optional`, or a run will refuse to start.

If PowerShell says that running scripts is disabled, type `npm.cmd` and `belay.cmd` instead of `npm` and `belay`, or allow local scripts for your account once: `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.

Check it:

```powershell
belay --version
```

It should print `belay 0.7.0`. `belay --help` prints `belay 0.7.0 — orchestration harness`, then every command with its mode.

### If belay cannot find Claude Code

belay starts Claude Code itself, never through a shell. It looks in this order:

1. the environment variable `BELAY_CLAUDE_EXE`;
2. `claude_exe` in `belay.config.json`;
3. `claude` on PATH. An npm `claude.cmd` shim is followed to the package's own `claude.exe`.

Codex is found the same way: `BELAY_CODEX_EXE`, then `codex_exe`, then `codex` on PATH. `belay doctor` shows the path it found and where that came from.

## 5. Prepare a project

Use a git repository you are happy for agents to change. It needs at least one commit, because each task's worktree is cut from a commit. For a new folder:

```powershell
cd C:\path\to\your-project
git init
git add -A
git commit -m "first commit"
```

Commit anything you want the workers to see. Uncommitted changes are not in their worktrees, and belay does not warn you about them, except for Claude Code files such as `CLAUDE.md` (no warning for those either when `worker_surface` is `locked`).

## 6. belay init

```powershell
belay init --gitignore
```

In a terminal, `belay init` asks:

```
Download the embedding model now (about 252 MB, one time)? [Y/n]
```

Answer `y`, or press Enter. `--fetch` downloads without asking, and `--no-fetch` never asks. Outside a terminal it does not ask: if the model is missing it prints one line naming `belay embedder fetch`, and if the model is already there it says nothing about it.

During a download it prints a line per file. Then it prints:

```
wrote C:/path/to/your-project/belay.config.json (<n> bytes)
created C:/path/to/your-project/.belay
notes project your-project (from folder name your-project); change it with: belay settings memory.project <name>
added .belay/ to C:/path/to/your-project/.gitignore
commit belay.config.json, .gitignore (and belay-spec.json if you made one) before your first run: a merge into your branch is refused while they are uncommitted; do not commit .belay/, which holds the run store

next: belay run --interactive
  belay run --interactive starts an interactive session here with belay's own orchestrator instructions; they ship with belay and refresh on upgrade, so nothing is copied.
  to edit them: belay prompt --interactive --out prompt.md, then name it as "prompt_file" in a belay-spec.json
```

- The notes project name comes from the git remote `origin` when there is one, and from the folder name otherwise.
- Without `--gitignore`, belay does not edit your `.gitignore`. The `.belay` folder belay makes holds a `.gitignore` of its own, which keeps the whole folder out of git. A folder you named yourself, with `--data` or `data_dir`, or one made by belay 0.7.0 or older, does not get one: belay prints the line to add instead.
- If the repository has no commit yet, the `next:` lines start with `git add -A` and `git commit -m "first commit"`. If the folder is not in a git repository, `git init` comes before them. When git would take the run store, `belay init --gitignore` is listed before `git add -A`, or belay names the line to add by hand. When git already holds files of the store, a `git rm --cached` command comes before it too; it deletes nothing.
- If you declined the download, the `next:` lines start with `belay embedder fetch`.
- `belay init --spec` also writes a starter `belay-spec.json`. It never overwrites one.
- `belay init` never overwrites an existing `belay.config.json`, and refuses to write one in your home folder.

Commit `belay.config.json`, and `.gitignore` too.

## 7. The embedding model, if you skipped it

```powershell
belay embedder fetch
```

This downloads `onnx-community/voyage-4-nano-ONNX` from huggingface.co into `%LOCALAPPDATA%\belay\models`, and checks each file's size and sha256 against belay's own table. It prints a line per file as it downloads, then a summary followed by one line per file:

```
fetched onnx-community/voyage-4-nano-ONNX@<sha> into <folder>: 5 files, 252388224 bytes, <ms> ms
```

If you run it again, it prints `... already present at <folder>; no request made`. `belay embedder verify` re-hashes what is there. The download is needed once per machine. It is belay's only network use.

## 8. belay doctor

```powershell
belay doctor
```

On a ready project with no run yet, the first line is:

```
ready to run: there is no store here yet; the first run creates it
```

It is followed by the config, store and mode lines, one row per check with its evidence, and a line that counts the rows by state (ok, missing, error, not yet). Once a run has made the store, there is no first verdict line: the output starts with `config:`.

- `not yet` rows (`store-db`, `memory-index`) are normal before the first run.
- `missing codex-binary` is normal without Codex. It does not stop a run.
- `not ready to run: <checks> need action` names what to fix, and each row says how.
- `check first: <checks>` names what does not stop a run from starting but can make it fail: a Node.js older than belay needs, or no name and email for git.
- `belay doctor` changes nothing. `belay doctor --fix` only creates a missing data folder.

## 9. First run

```powershell
belay run --interactive
```

belay first prints which spec it used:

```
belay: no spec: belay's defaults for C:/path/to/your-project
```

Then it prints a line for each of these that applies:

- `belay: removing the reviewers' scratch of 1 ended run`: reviewers' test files that an ended run left in `.belay\scratch` are removed.
- `dead-run trees at start: ...`: what it removed of the finished worktrees of runs that crashed or were cut short.
- `belay run: checks and git hooks run without STRIPE_TEST_KEY: ...`: your shell has a variable that looks like a secret, and the project's files mention it. A similar line, `agents run without ...`, names one that an MCP server of yours reads. If it is needed, stop the run, type the command belay prints and start again.
- `belay run: by the setting pass_env, agents, checks and git hooks have ...`: the variables you let through. Check that you know every name.

Then, before it hands over the console:

```
belay run <run-id> (interactive)
Type your first message once Claude Code opens; belay passes no prompt.
If Claude Code asks whether to trust this folder, answer yes: declining ends the run.
Type /exit in Claude Code when you are finished: that ends the run.
```

Then Claude Code opens as the orchestrator. Type your brief. Type `/orch` to open the panel.

- Slash commands such as `/model` are fine. belay checks the model and the effort at the orchestrator's first reply only.
- If you set an effort for the orchestrator, an `/effort` change before its first reply is kept, and the receipt names it. With `worker_surface` set to `locked` it makes the run end as failed.
- `/resume` before your first message is allowed: the receipt names the conversation you moved to and its last model and permission mode, which belay records but does not check. A `/resume` after your first message is not recorded.
- Quit with `/exit` to end the run.

After you quit, belay closes the run. It stops the workers, removes the worktrees it no longer needs, and prints a receipt with:

- the run id and how it ended;
- the exit code of the orchestrator's Claude Code session and the run's fix limits;
- the worktrees it removed and kept, with the reason for each it kept;
- one `cost:` line saying what the run cost and how sure belay is of it;
- a `needs a look:` line, only when the run held an escalation, an exception or a worker whose last turn failed, left finished work off its branch or could not check that, ended on a red head, or (headless) ended because its orchestrator failed: then it names the cause and the unfinished tasks, and a line below it says how to go on;
- the path of `run.json` in `%TEMP%\belay-run\<run-id>\`.

When a `belay run` starts, it prints `recorded the end of run <id>: its processes were gone` for each earlier run of the project that was killed without writing its end and whose processes are proven gone.

belay prints a line when the tree clean-up starts, with the number of trees. It can take a while, so keep the window open and wait for the receipt. `belay run` exits 0 only when the run closed cleanly.

The work is on the branch `belay/integrate/<run-id>`. To land it, run this on your own branch:

```powershell
git merge --ff-only belay/integrate/<run-id>
```

## 10. A headless run (optional)

A headless run has no chat. The orchestrator works from a brief in a file.

1. Write a starter spec:

   ```powershell
   belay init --spec
   ```

   It writes `belay-spec.json`:

   ```json
   {
     "worktree": ".",
     "mode": "interactive"
   }
   ```

2. Remove the `"mode"` line (headless is the default) and add `"brief_file": "brief.md"`. Write the task, and how to check it, in `brief.md`. A headless spec with neither `brief_file` nor `prompt_file` is refused. Add limits if you want them:

   ```json
   {
     "worktree": ".",
     "brief_file": "brief.md",
     "timeout_ms": 1800000,
     "budget_usd": 6
   }
   ```

   - **`timeout_ms`** is the run's time bound in milliseconds. The default is 0, no bound.
     - In a run with a plan, the orchestrator is told once when 80% of the bound has passed.
     - At the bound, belay waits for a git call it is running (such as a merge or a worktree change), then closes the orchestrator's input and ends the run.
     - A paused run's clock stops.
   - **`silent_after_ms`** (optional, 180000 to 3600000, default 300000) is how long a headless orchestrator's turn may produce no output at all before belay stops holding the run open for it.
     - The count starts at the orchestrator's own last output (text, a tool call, a tool's progress heartbeat, a thinking line). Claude Code's acknowledgement of a message belay wrote to it does not count, so belay's own notices cannot keep a dead turn open. Time the machine spent asleep is not counted.
     - A turn that thinks or runs a tool is not silent: those produce output about every second and every 30 seconds. A long text answer, or a very large file written in one tool call, produces none until it is whole (about 2 seconds per KB), so a limit that is too low can end a healthy turn.
     - After that long the run closes as soon as nothing else holds it. A worker mid-turn is waited for, and so is background work the orchestrator started and left running (a background command or subagent; the hold ends 30 minutes after that work started). Each notice belay still owes the orchestrator before a close (open tasks, uncommitted trees, unread steps) is written once and holds the close until it is answered or `mcp_tool_timeout_ms` (default 120000) passes. Then belay waits for a git call it is running (such as a merge or a worktree change), the orchestrator's input is closed, and `close_grace_ms` (default 10000) is allowed before it is killed.
     - So with the defaults a hung turn ends about 5 minutes after its last output when nothing is owed, and at most about 11 minutes after it when all three notices are owed (300 s, three timeouts of 120 s, 10 s). Those figures leave out the background hold above (up to 30 minutes) and a git call that is still running (it is bounded by its own timeout, not by these figures). A planned run's stall reminders are writes of the same kind and can add one more timeout after the last of them. Raising `mcp_tool_timeout_ms` lengthens each of those waits.
     - The run exits 1, and `ended_by` says the orchestrator's turn went silent, where its stream is (`stream.jsonl` in the run's `orchestrator_dir`) and that `silent_after_ms` can be raised.
     - The same number decides when a worker is called silent.
   - **`budget_usd`** is a spend limit in dollars at API rates.
     - Once the cost of finished turns reaches 90% of the limit, belay pauses the run: its workers are parked and the plan starts no new step. A turn's cost counts only when the turn ends, so one long turn can take the run to the limit or past it before the pause. The run is not stopped.
     - A headless run whose last turn reaches the 90% with nothing left to do is not paused: it ends, and its receipt says so.
     - A paused run waits until you resume it. Without `--json`, its console prints one line that says why it paused and how to resume it: `belay resume <run-id> --budget <usd>` or `--over-budget`.
     - A headless orchestrator's spend counts toward the limit; an interactive one's does not.
     - Codex turns report no dollars and count as unknown.
   - **`merge_into`** set to `"allowed"` lets the orchestrator merge into any branch of yours without asking you, in an interactive run with this spec too. Name the branch in the brief, but belay does not check that the orchestrator keeps to it. Without the setting such a merge needs your approval, which a headless run does not wait for, so the work normally stays on `belay/integrate/<run-id>`.
     - If your branch is checked out, belay only prepares the merge, and `belay notices` prints the command that lands it. With uncommitted files there, belay refuses the merge.

3. Commit the spec and the brief, then start the run:

   ```powershell
   belay run belay-spec.json
   ```

The console stays quiet while the run works, and prints a line if the run pauses. With a budget set, the first line is a note about Codex and budgets, whether or not the run uses Codex. No run id is printed at the start. During the run, `belay status` shows it on its `run:` line, and `belay stop <run-id>` stops the run early.

At the end belay prints its receipt, starting with `run_id: <run-id>`. The orchestrator's closing report, with the command that lands the work, is in its transcript:

```powershell
belay transcript <run-id>
```

A run that ended with work left (stopped, out of time, a usage limit, a crash) can go on, with its tasks, reviews and branches. When it ends with unfinished work, belay prints the command; it is the one you started it with, plus the run id:

```powershell
belay run belay-spec.json --continue <run-id>
```

## Updating

1. Stop any live run: `belay status`, then `belay stop <run-id>`.
2. Install again:

   ```powershell
   npm install -g --allow-git=root github:aschwa1012/belay#v0.7.0
   ```

3. Check the store and your instructions:
   - From 0.7.0 or older: the commands that check the work (such as `npm test`), git hooks and belay's own git calls no longer get variables from your shell whose names look like secrets (`..._KEY`, `..._TOKEN`, `..._PASSWORD` and the like). If your tests, a hook or a Git LFS download need some, name them all in one command, in the project's folder. Every worker can then read them:

     ```powershell
     belay settings pass_env STRIPE_TEST_KEY,NPM_TOKEN
     ```

   - The model stays in its cache. If you had fetched larger search models or rerankers with 0.7.0 or older, nothing uses them now and belay does not delete them. To free the space, delete these yourself while no run is live: everything in `%LOCALAPPDATA%\belay\models` except the folders `onnx-community` and `Xenova`, and the whole folder `%LOCALAPPDATA%\belay\gpu-runtime`.
   - Back up `.belay\` before the first run of a new version, because that run upgrades the store in place. From 0.4.0, the store keeps schema version 3 and gains columns and indexes.
   - If you copied the orchestrator instructions into a `prompt_file`, the old copy still runs, with a warning that it is stale. To get the changes, write it again with `belay prompt --interactive` (or `--headless`, for the mode your copy was for) `--out <your prompt_file> --force`, then make your edits again. A run with no spec, or with `brief_file`, picks up the new instructions by itself.

[CHANGELOG.md](CHANGELOG.md) says what each release changes.

## Uninstalling

```powershell
npm uninstall -g @aschwa1012/belay
```

This leaves your data. Remove it by hand if you want it gone:

- each project's `.belay\` folder and `belay.config.json`;
- the `<project>.worktrees\` folder beside each project, and the `belay/*` branches (`git branch --list "belay/*"`);
- `%LOCALAPPDATA%\belay\models` (the model);
- `%LOCALAPPDATA%\belay\gpu-runtime`, if belay 0.7.0 or older made it;
- `%TEMP%\belay-run\` (orchestrator files and run receipts);
- `%TEMP%\belay\` (the workers' temp folders).

## Troubleshooting

**`belay run --interactive needs an initialised project`.** Run `belay init` in the project folder first. The home folder is never a project.

**`the repository has no commit yet`.** Type the commands the message lists, one at a time, then start again. Those before `git add -A` keep the run store out of git.

**`... is not in a git repository`.** The run can research, but it cannot build: each task's worktree is cut from a commit. End the run, type the commands the warning lists, and start a new run.

**`the embedder could not be warmed, so the run did not start`.** If the message names a missing model, run the `belay embedder fetch` command it gives, then start again. Otherwise run `belay doctor`. If doctor says `@huggingface/transformers` is not installed, reinstall belay without `--omit=optional`. To run without the model, use `belay settings memory.on_embedder_failure keyword` (keyword search only) or `off` (no memory).

**`surface gate failed (session): model: ...`.** The orchestrator's model changed in a way other than `/model`. Start a new run.

**`surface gate failed (session): effort: ...`.** The effort changed before the orchestrator's first reply, usually through `/effort`. This happens only when `worker_surface` is `locked`. Start a new run and leave the effort as it is until the first reply.

**`surface gate failed (session): permission_mode: got ..., requested auto`.** The interactive session began in `bypassPermissions` or `dontAsk` mode. If a setting selects it, remove it, and start a new run.

**`Claude Code ... is below the floor 2.1.354`** (the interactive orchestrator), or **`the session reported Claude Code ... and belay needs 2.1.354 or later`** (a worker or the headless orchestrator). Update Claude Code. If `BELAY_CLAUDE_EXE` is set, check that it points at the new install.

**`account connector(s) outside the allowed set are in the init: claude.ai <Name>`.** A session on your own setup (the default) showed an account connector that `workers.connectors` (or the agent type's `connectors`) does not allow. A worker's start is retried once with the name denied; the headless orchestrator's is not, and the run does not begin. To keep the connector out, add `"claude.ai <Name>"` under `mcp_servers` in `exclude` (`workers.exclude`, or `agents.orchestrator.exclude` for the orchestrator). To allow it, add it to the `connectors` list.

**`MCP server(s) the user excluded are present: <name>`.** A server named in `exclude.mcp_servers` still connected. A server that a plugin brings may not be stopped by its own name (not measured): exclude the plugin. Or take the name out of `exclude`.

**An MCP server or hook works in your own sessions but not in a run.** With `worker_surface` set to `locked`, none of yours load. Otherwise it may read a variable from your shell that belay does not pass on. Name the variable with `belay settings pass_env <NAME>` and start the run again; every worker can then read it. To keep the key from the agents' shells, put the key itself, not `${NAME}`, in the server's own `env` entry in your user-level configuration, never in a `.mcp.json` you commit. [Known limits](docs/known-limits.md) has the other ways, and what each one exposes.

**`worker_spawn: connector(s) <name> are not allowed for this worker` (`E_CONNECTOR_NOT_ALLOWED`).** The orchestrator asked for a connector that the config's list for that worker type does not include. A spawn may narrow the list, never widen it. Add the connector to that type's `connectors` if it has one, otherwise to `workers.connectors`, and start again, or have the orchestrator leave it out.

**`permission_mode "..." is refused`.** A worker was asked for a mode belay does not launch. belay launches `auto`, `default`, `acceptEdits`, `plan` and `dontAsk`, and never `bypassPermissions`.

**The run ended at the trust prompt.** The folder was not trusted. Start again and answer yes.

**`operator quit before the first message`.** You quit before any prompt reached the model. Nothing ran, and the exit code is 0.

**A run is still alive after you expected it to end.** Find it with `belay status`, then run `belay stop <run-id>`. belay stops processes by exact process id. If it cannot prove a process is the one it started, it refuses, names the pid and prints how to end that process yourself.

**A run crashed or ended with work left.** You can carry it on, with its tasks, reviews and branches. `belay status` names the last run. In the project's folder, type `belay run --interactive --continue <run-id>`, or `belay run belay-spec.json --continue <run-id>` for a headless run. If an interactive run was started with a spec file, name that file after `run`.

**A run crashed and left worktrees.** The next `belay run` in the project removes the finished ones at its start. To do it now, `belay worktree prune` lists what it would remove, and `belay worktree prune --yes` removes it.

**A task fails with a `Co-Authored-By` or "Generated with" line.** Its commits carry an attribution line. The failure gives the command that rewrites them. Or set `"allow_commit_attribution": true` in the run spec.

**A task's check fails to start a tool.** Checks run without a shell.
- `npm` and `npx` start only when npm is installed beside the Node that runs belay, as the standard Node.js installer does.
- Other `.cmd` tools, such as `pnpm`, `yarn` or `tsc`, do not start by their name, and pipes and `&&` do not work.

Start a tool of the project through `npx`, or name the shell. In `belay.config.json` or a run spec, `merge_checks` then looks like this (in the config it goes under `run`):

```json
"merge_checks": [
  { "argv": ["npx", "tsc", "--noEmit"] },
  { "argv": ["cmd", "/c", "pnpm test"] }
]
```

The checks of a single task are the orchestrator's: ask it to write them the same way. `node <script>` and `node --test` always start.

**A check or a git hook fails because a key is missing.** Checks and git hooks do not get variables from your shell whose names look like secrets. A failed check says `belay held back <NAME> from this check` when its output or the project's files name the variable. A failed hook says `belay held back <NAME> from this git hook` only when its own output names it. Otherwise you see only the error of the test or the hook. Type the command that the message gives, or name the variable yourself, then start the run again:

```powershell
belay settings pass_env STRIPE_TEST_KEY,NPM_TOKEN
```

The command replaces the whole list, so give all the names at once: names only, never values. Every worker can read a variable you name. [Known limits](docs/known-limits.md) says which names are held back.
