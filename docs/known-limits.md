# Known limits

The limits most likely to matter, grouped by topic. Each entry says what happens and what to do. Every release's full list of known limits is in [CHANGELOG.md](../CHANGELOG.md). The [README](../README.md) is the overview; [INSTALL.md](../INSTALL.md) is the step-by-step guide.

## Status

- **0.6.1, early.** belay is built and used by one developer. Spec keys, defaults and the store layout can still change between releases. Read [CHANGELOG.md](../CHANGELOG.md) before you upgrade.
- **Windows only.** belay runs on Windows 10 and 11. It does not work on macOS or Linux yet.

## What belay is not

- **Not a replacement for Claude Code's own subagents or agent teams.** For most single tasks those are simpler. belay works differently, and is not shown to be better: nothing has measured it against native Claude Code.
- **Not a sandbox.** A worker acts with your user's permissions. Its Edit and Write tools, and its shell commands, can write anywhere you can, including other tasks' trees and your main checkout. Worktrees and tool lists keep agents apart from each other. They do not contain them.
- **Not a service.** There is no daemon. belay runs while a run or a command runs, and stops when it ends.
- **Not an API client, unless you say so.** By default belay runs Claude Code on your subscription login. It does not pass API keys to the sessions it starts, and it refuses a worker that reports any API key source. To bill a run to an API key instead, start it with `belay run --allow-api-key` (or your own `BELAY_ALLOW_API_KEY=1`). A config file or a run spec cannot turn it on, a worker cannot either, and a run that already bills a key does not pass it on. belay says so when the run starts and shows the billing source in `belay status` and `belay agents`. The key is then in every worker's shell environment. Codex is not covered.

## Setting up and starting a run

- **Claude Code version.** Below 2.1.280, the session is ended at or soon after your first message. Check with `claude --version` and update Claude Code first.
- **A new built-in plugin in Claude Code.** belay switches off the built-in plugin it knows of (`claude-platform`). If a later Claude Code adds another, an interactive run ends at start with a message naming it. Update belay, or add `"<name>@builtin": false` under `enabledPlugins` in your own Claude Code settings: belay carries every name there into its launch as off.
- **The embedding model.** belay downloads one embedding model, about 252 MB, once per machine. A run with notes on warms the model before anything starts, and refuses to start if it cannot load it. `belay embedder fetch` downloads it. To start without it, use `belay settings memory.on_embedder_failure keyword` (keyword search only) or `off` (no memory). A run with notes off (and no first-message index) does not need the model.
- **Notes are on.** Workers hand back short notes for later runs of the same project. `belay settings memory.notes false` turns them off.
- **Uncommitted changes are not in the workers' trees.** Each task's worktree is cut from your last commit. Commit what the workers should see before you start.
- **Your own Claude Code setup is off inside a run, by default.** The orchestrator and workers run with belay's tools and belay's one MCP server. They do not get your settings, plugins, skills, other MCP servers, global `CLAUDE.md` or auto memory. The orchestrator can also message other Claude sessions on this machine (`SendMessage`, `ListAgents`). Your project's own `CLAUDE.md` and `CLAUDE.local.md` are passed in, as they are on disk when the run starts. With `worker_surface` set to `pass` (opt-in, in `belay.config.json`, or per agent type), an agent also gets a copy of your global `CLAUDE.md` frozen at the run's start.
- **The `pass` worker surface covers Claude Code workers.** With `worker_surface: "pass"`, a Claude Code worker launches on your own Claude Code setup (settings, plugins, servers, skills and built-in tools). A reviewer, and a worker (a researcher too) on a review task, read only your user-level settings (`--setting-sources user`), so nothing in the tree they judge loads (no `CLAUDE.md`, `.claude/settings`, `.mcp.json`, skills or agents from that tree); they get their type's deny list and any spawn narrowing like other pass workers. A researcher also has no `Bash`, `PowerShell` or `Monitor`, on a review task too (the tools that run commands or open network connections: its `agents.researcher.deny_tools`, which you can change; a tool in a deny list cannot be named in a spawn's `allowed_tools`). A deny list names built-in tools only: an MCP tool of your own that runs commands is not denied. In pass mode the type's `tools` list is not used, so a researcher can have `Edit` and `Write`, which its locked launch does not. A spawn's `allowed_tools` narrows the built-in tools to the names it lists (`--tools`) and leaves MCP tools alone; `Skill` and `ToolSearch` are built-in tools, so a narrowing that leaves them out removes them (skills then cannot be called), and belay does not check the session's built-in tools against the narrowing. A worker spawned in pass mode cannot be relaunched by belay 0.6.1 or older: its stored tool record has a new shape, and the older version refuses with `tools_record_invalid` (stop still works). Belay's stage jobs and Codex workers still launch locked. Account connectors (mail, chat, calendar, files) are off unless `workers.connectors` (or a type's own `connectors`, which replaces it) names them. The deny is by name: belay denies the connectors it knows (one key of Claude Code's own state file, an undocumented file that lists only connectors that have connected before, plus every connector an earlier session of the same process showed), and the start check refuses a session that lists any other. A connector belay has not seen before (one signed in on your account but not yet connected in Claude Code on this machine, one added since, or one renamed) therefore costs one extra start of that worker's session: belay ends the first, starts it once more with the name denied, and records the retry in the worker's surface record; a second refusal, or any other reason, is reported as it is. Names are kept only for the life of the process (the run's orchestrator adapter), never on disk. A connector on your account that is not signed in (`needs-auth`) or has failed is not refused and costs nothing extra: the receipts showed it with no tools, and it is listed in the surface record (`present_not_connected`). Claude Code can list a sign-in tool for such a connector; a worker can call it but cannot complete the sign-in, which needs you in a browser. From the second launch of a run the connector is denied by name. A resume that fails twice during a connector retry is reported as a failed start. A plugin's own server for the same service is yours, not a connector, and the deny does not reach it. The tools that start agents or message other sessions stay denied unless `workers.allow_subagents: true` is set. If rewriting a worker's launch files fails when its mode changes, the next launch is refused with an error that names the settings file, not the failed write. The size of the frozen global instruction file is not bounded.
- **`workers.exclude` keeps an MCP server from connecting by its exact name.** An excluded server is written under `deniedMcpServers` in belay's settings file, so Claude Code never starts it and the session does not list it; name it as the session's init shows it (`my-local-db`). An excluded server or tool still in the init refuses the start. Not measured: a server defined at user scope, a server that comes from a plugin (exclude the plugin instead), a reviewer (user-level settings only), and whether the entry merges with a `deniedMcpServers` list of your own; if a deny does not take effect, the launch is refused at start and names the server. A server whose name belay does not know exactly is not excluded. The exclusions apply to every pass-mode agent, the headless orchestrator included; the exclusions of `agents.orchestrator` apply to the interactive orchestrator too.
- **Both orchestrators can run on your setup.** With `agents.orchestrator.worker_surface` (or the top-level `worker_surface`) set to `pass`, `belay run` launches the orchestrator on your own Claude Code setup, with your frozen global `CLAUDE.md`. It keeps the tools that start agents and message other sessions. For the headless orchestrator (`belay run` without `--interactive`), account connectors stay off unless `agents.orchestrator.connectors` names some (it reads no other list); the headless orchestrator's start is not retried, so a connector signed in on your account but not yet connected in Claude Code on this machine (or added since) refuses its start and the run does not begin: the message names it, and adding `claude.ai <Name>` to `agents.orchestrator.exclude`'s `mcp_servers` denies it; a connector that needs sign-in is only recorded. `agents.orchestrator.connectors` does not apply to the interactive orchestrator. For the headless orchestrator belay checks only the subscription, the version floor, the permission mode and its own adapter. What the session had is in the run's `orchestrator.surface_record` (`run.json`, `--json`); its first call's size is filled in when its first turn ends. A native subagent the orchestrator waits for in the foreground works. One it starts in the background can be ended when the run closes, because the orchestrator's turn ends while it still runs and belay closes the run shortly after (about 10 seconds in the measurement). The orchestrator's token counts leave out its subagents' tokens; its cost includes them up to the last reply belay reads, so the cost of a background subagent the run's close ended is missing.

  `belay run --interactive` reads the same setting. In pass mode the session is yours: your settings, plugins, servers, skills and built-in tools load, and your account connectors stay on (it is your own session), and your global `CLAUDE.md` comes once, as the frozen copy. belay records instead of ending the session for what it loaded: instruction files (a count), skills, plugin agents and commands, plugins and every server's status, with the first call's size, in the run's `orchestrator.surface_record`. Still ending the session or failing the run: a Claude Code below the version floor, a different permission mode (the session) or model (the run) than asked for, and a changed copy of belay's own plugin. What is recorded is not checked: belay's own tool names are compared with the adapter's listing and any difference is recorded only; nothing refuses a session that loaded a server called `belay` of its own, or that runs on an API key set in your settings `env` or by `apiKeyHelper`. Your project's `CLAUDE.md` is in context twice (the live file and belay's frozen copy). A `UserPromptSubmit` hook of yours runs before every wake (about 3 seconds in the measurement), and one that blocks the prompt drops the wake without belay knowing, so the orchestrator is not told. An excluded server that still connects in this session is recorded (its name is in both `exclusions` and `servers`), not refused. The record is written when the session closes, so `belay status` shows none while the run is live. The record's lists come from Claude Code's debug log and session file, whose formats are not documented and were read on one Claude Code version; a list that cannot be read is left empty. The session file lists only the tools Claude Code defers, so the record's tool list is partial. A native subagent's tokens may be missing from the session's cost (not measured). The locked launch is as before: it ends the session when a plugin, skill, server or instruction file loads.
- **Permission mode.** belay starts the orchestrator and every worker in Claude Code's `auto` permission mode. If Claude Code gives the orchestrator another mode, belay ends the session and says which mode it got.
- **`/model` and `/effort` are checked at the first reply only.**
  - A `/model` typed before the orchestrator's first reply is recorded, and the run still ends normally.
  - If you started the run with an effort (`--effort` or `agents.orchestrator.effort`), an `/effort` change before the first reply makes the run end as failed.
  - Nothing after the first reply is checked.
- **The trust prompt.** If Claude Code asks whether to trust the folder, answer yes. Declining ends the run.
- **belay makes files and branches beside your project:**
  - a `<project>.worktrees\` folder next to the project folder, which can stay behind empty;
  - `belay/<task>` and `belay/integrate/<run-id>` branches;
  - `.belay\` inside the project;
  - run files in `%TEMP%\belay-run\<run-id>\`.

  At the end of a run, belay removes the finished worktrees and keeps every branch. At the start of a run, it removes the finished worktrees earlier runs left behind. Set `"keep_task_worktrees": true` in a spec to keep them. Work that landed some other way, such as a squash pull request, reads as not merged unless you name a ref you keep current: `"landed_on": "origin/main"` in the spec, `run.landed_on` in `belay.config.json`, or `belay worktree prune --landed-on origin/main`. belay never fetches it. The checks lean toward "not landed", with two exceptions: the merge check runs the merge drivers your repository's config names, so a driver such as `merge=ours` can make it read a change as landed that the ref overrode, and a change that only switches line endings can match a commit of the ref that reverses it.
- **Commit what `belay init` wrote before your first run.** A merge into your branch is refused while `belay.config.json` and `.gitignore` (and `belay-spec.json`, if you made one) are uncommitted. The refusal names up to three such paths and never lists the run store. If the configured data folder and the folder on disk differ only in letter case, the store's paths are listed among yours, and the refusal for the run's integration tree keeps its old wording, without paths.

## Workers

- **Builders do not start in the worktree.** A Claude Code builder's session starts in a folder of its own, `.belay\workers\<id>\home`. The folder that holds the run's worktrees is added to the session, and the builder works in its task's worktree by absolute path. Git hooks and git config in the worktree still apply to its commits.
- **A worker's writes are not fenced to its tree.** That covers Edit, Write and shell commands.
- **A worker's shell cannot start its own `claude` or `codex` session, but the guard is a textual net.** It covers Claude Code workers only (a Codex worker has no guard hook), and `workers.allow_subagents: true` lifts it. A script written to disk, a command built at run time, an alias, or a substitution inside double quotes escapes it. `start "" claude -p x`, `Start-Process` with its arguments as one quoted string and `codex "prompt"` with no subcommand are not caught, and `claude --debug mcp list` is refused.
- **Commit attribution lines fail a task.** A worker's commit with a `Co-Authored-By` or "Generated with Claude Code" line fails that task's check. Set `"allow_commit_attribution": true` to allow them.
- **Checks run without a shell.**
  - `npm` and `npx` start only when npm is installed beside the Node that runs belay, as the standard Node.js installer does.
  - Pipes, `&&` and other `.cmd` tools do not work.
  - A test command such as `node --test` always starts.
- **A worker's background command keeps it busy only for a while.** It counts while the worker still holds its task, and for at most 30 minutes from the command's start. After that, or once the worker has handed back, the worker looks idle to the stall check and the idle close.
- **belay reports commits that break a convention, but does not enforce one.** It reports long subjects and missing bodies. Spell your convention out in the brief.

## Plans

- **The plan's fix rounds stop at a limit.** After `max_fix_rounds` fix rounds (two per task by default) the plan makes no more and wakes the orchestrator, which decides whether another round is worth it. Fixes for a merge conflict count apart, at most `max_conflict_rounds` per task (three by default).
- **An exception halts the plan for that task.** When belay wakes the orchestrator about a task, it takes no more steps on that task until the orchestrator acts on it or amends its plan.
- **An early evaluation leaves the plan.** A task the orchestrator evaluates before its worker hands back is outside the plan: the orchestrator is woken and does its review and merge itself. A task it assigns by hand only skips the plan's build step; the plan still reviews, fixes and merges it.
- **A worker spawned by hand is not stopped when its work is done**, unless the run sets `stop_idle_on_done`. A worker the plan spawned is stopped once its work is merged or cancelled.
- **A red merged head holds the tasks that depend on it.** While the merged code's checks fail and the plan's own fix rounds cannot repair it, tasks that depend on the red tasks wait until the head is green.
- **A silent worker is restarted only if it is a Claude Code worker.**
- **A dependent task is cut when its dependency is done.** Under a plan that does not merge, a task with one finished dependency is cut from the dependency's branch, possibly before its review, so a later fix to the dependency is not in the dependent's tree. A dependent whose tree the orchestrator makes at task creation is still cut from the repository's head. If the dependency's tree and branch were removed, the dependent's build fails. Merging both tasks by hand into a new branch needs an explicit base.
- **A failed-review wake leaves the merge to the orchestrator.** After another reviewer holds a re-review, the orchestrator's own merge of the fix does not lift the halt. A very long cause is cut to its start and end.
- **Other wakes.** Besides the cases the README names, the orchestrator is also woken for a step the plan leaves to it (a plan with no review step), an evaluation the plan cannot carry (a commit refused for a reason other than a hook, or a review with no verdict after one re-ask), and a silent worker the plan did not start.

## Reviews

- **The rule that a worker is refused the review of work it wrote has holes:**
  - two reviewers in one tree;
  - a shared reviewer writing while a fix runs in that tree;
  - a reviewer editing after it hands back;
  - review leases that end with no comparison.

  For work that matters, read the merged diff before you land it.
- **A reviewer's notes may name no tree.** A Claude Code reviewer has no tree of its own, so belay uses the live tree of the work its task depends on when that is exactly one tree. A review whose task depends on work in two different trees records no tree for its notes and head, and a home builder whose own tree was removed while its dependency's tree is live resolves to the dependency's tree.
- **belay can refuse a re-review because it could not read the reviewer's tree.** The refusal names the cause:
  - a `git stash` in the repository during the review;
  - a flagged file;
  - more than 100 uncommitted paths in the reviewer's tree;
  - a 20-second time-out.

  Do not stash in the project during a run.

## Merging and landing

- **Merges run one at a time.** All the check commands of a merge you or the orchestrator make share a 540-second budget, so keep checks short. A merge the run's plan makes gets the sum of its commands' own time-outs instead, at most 6 hours.
- **A merge can run with no checks** when the run sets no `merge_checks` and its tasks name no acceptance commands. Set `merge_checks` in the run spec, or as `run.merge_checks` in `belay.config.json`.
- **A merge made by hand is accepted for unreviewed or refuted work.** `belay worktree merge` is your override: it prints the review state it merged over (held, refuted by which worker, not reviewed, or not yet decided; also `review_at_merge` in `--json`) and that the run's merge checks were not run, but it does not refuse. A run whose id is literally `cli` has its merge checks run on every hand merge.
- **Read the last merge's result before you land.** A headless run that ends with failing merged code still exits 0; only its closing "needs a look" line and the receipt say the head is red. A merge made with `evaluate: false` and a check of its own lifts a red-head halt; the done wake and the closing report then say which earlier check was not re-run, and the "needs a look" line still reads the head as red. A done wake that runs short of room drops that clause; it never falls back to "checks passed".
- **Landing when your branch has moved.** If `git merge --ff-only belay/integrate/<run-id>` refuses because your branch has moved, `git merge belay/integrate/<run-id>` makes a merge that belay has not checked.
- **After you quit, belay's exit text does not say what merged or give the land command.** It prints what the run cost and, when something needs it, a "needs a look" line. When the work is done, the orchestrator tells you what merged and gives the command that lands it: ask it for the closing report before you quit if you have not seen it. For the rest use the orchestrator's closing report (`belay transcript <run-id>` for a headless run) and `belay receipts <run-id>`.

## Running and watching

- **Keep the machine awake for long runs.** The silent-worker, stall and orchestrator-silence checks count only awake time, and a busy worker keeps its lease through a sleep. The run's time limit, the merge check budget and a few internal wait bounds still run on the clock, so a sleep may count against them.
- **A run with `"policy": null` gets no stall wake.**
- **A large run's task list is cut to fit.** The orchestrator's task list keeps a finished task to one short row. When the answer is still over about 9 KB, the oldest finished rows are named by id only, or rows that still need a look become stubs; the orchestrator asks for a task by id to see it in full. At 400 tasks the answer can still be 23 to 40 KB with every open row a stub.
- **The close takes a while.** belay prints a line when the tree clean-up starts. It can take a while, so wait for the receipt.
- **Ctrl-C during the close** cuts the clean-up stages short.
- **A git trace file can stay in the temp folder.** belay traces some git calls to a file in the temp folder that holds git's arguments and repository paths. It removes the file when it exits during such a call, but a killed belay process leaves it until a later belay command that runs git removes it, and a git command started after the exit (from a hook, say) can write it again.

## Headless runs

- **How a headless run ends.** The run ends when the orchestrator ends it, when a time bound you set runs out, or when an orchestrator turn that never ends has produced no output for `silent_after_ms` (default 5 minutes of awake time) and nothing else holds the run (a worker mid-turn, or a notice belay is still waiting on, up to `mcp_tool_timeout_ms` each, default 2 minutes). That ends the run with exit 1.
- **The orchestrator's own background work keeps the run open.** While a background subagent or shell command of the orchestrator is listed as running, belay does not close the run's stdin, for at most 30 minutes from the task's start or until `timeout_ms`. The orchestrator's token counts do not include its subagents' tokens; its cost does.
- **A background command the orchestrator leaves running holds a run with no `timeout_ms` open for up to 30 minutes.** A server or a watcher the orchestrator started used to be ended about 10 seconds after its last turn.
- **When the 30-minute cap ends a hold, the run's end reason does not name the task that was cut.** The hold records name it.
- **After an orchestrator's background shell command ends, a close can come before the turn that reports it starts.** The window is a few tens of milliseconds.
- **A run that ends on its own waits for a git call belay is running, such as a merge or a worktree change.** That covers the idle close (a silent turn's included) and the time bound, each call is bounded by its own timeout, and the end reason names the wait. Only the git process in flight is waited for, not the remaining steps of its merge; git that belay runs through its command runner (evaluation and review reads) and git made on the orchestrator's adapter side are not waited for; a stop, Ctrl+C or the time bound during the wait ends it at once.
- **A headless spec with neither `brief_file` nor `prompt_file` is refused.**
- **An interactive spec refuses `timeout_ms`.**
- **While it runs, the console stays quiet.** With a budget set, the first line is a note about Codex and budgets, whether or not the run uses Codex. belay prints no run id at the start: during the run, `belay status` shows it on its `run:` line, and `belay stop <run-id>` stops the run early.
- **The closing report is in the transcript.** At the end, belay prints its receipt, which starts with `run_id: <run-id>`. The orchestrator's closing report, with the command that lands the work, is in its transcript. Read it with `belay transcript <run-id>`.

## Cost and budgets

- **A run spends your Claude subscription usage**, or, if you start it with `--allow-api-key`, bills your API key. Every worker is a full Claude Code session, so the number of workers drives most of the cost.
- **Costs are estimates at API rates, not a bill**, unless the run bills an API key: then they are real dollars. An interactive orchestrator's own figure is estimated from its transcript.
- **There is no spend limit unless you set one**, with `"budget_usd"` in the run spec or `run.budget_usd` in `belay.config.json`. At 90% of the limit, belay pauses the run: its workers are parked and the plan starts no new step. The run is not stopped. Resume it with `belay resume <run-id> --budget <usd>` (a higher limit) or `--over-budget`.
- **An interactive orchestrator's spend is not counted** toward the limit. A headless orchestrator's spend is.
- **Codex turns report no dollars**, so they count as unknown toward a budget.
- **The close can spend a little.** If the run left notes pending, or notes that match or replace others, a Haiku job (at most $0.10 and 300 s) proposes what to do with them. Notes reported wrong wait for the archive review, which does not run at close unless you turn it on.

## Notes

- **Nothing measures whether notes help.** No study shows that notes make runs better, faster or cheaper.
- **Notes need a project name and redaction**, both on by default: a run that names no project takes one from the git remote `origin`, or the folder name.
- **A note reaches a later worker at the start only by its text.** belay offers at most five notes, within 1,600 bytes, and only those whose text is close in meaning to the task's. A note matched only by a file path or a subject is not offered. A note helps only if it is worded like the task that would trip on it.
- **The start-of-task notes need the default embedding model.** With another embedding model, or with keyword search only, no note qualifies, and the worker is told it can search instead. The relevance bar is provisional, set on the default model.
- **An unverified note is not a checked fact.** Workers are told never to state one as fact. The reviewer of the task that wrote a note judges it against quotes belay checks: `confirmed` makes a note that is not held verified, `refuted` reports it and holds it back, and `unsupported` leaves it as it is. A note the reviewer leaves out stays unverified. A held note is settled by the archive review, which archives it on its own cites that show it wrong, releases it (and so verifies it) on cites that show it correct, or leaves it held for you when it can do neither. `belay memory verify` cannot mark a note verified.
- **Withholding has a ceiling per run.** One run's reports withhold at most five notes, or a fifth of the project's live notes when that is smaller (but at least three). Past that, a reported note is still held for the archive review but stays visible to workers with a warning, and `belay notices` shows the run as disputed.
- **Notes leave the machine inside worker sessions.** They are stored and searched locally, but a note offered to a worker is part of that worker's Claude Code or Codex session.

## Codex workers

Codex CLI workers are supported, with limits:

- A builder or reviewer shared by several tasks must be Claude Code.
- Codex workers cannot be interrupted or paused. Stop them and restart them instead.
- belay's push, stash, kill-by-name and drive-root `/tmp` refusals, and the guard against starting a session, apply only to Claude Code workers.
- Codex reports no dollars, so `belay agents` and `belay receipts` show its cost as not priced (with its tokens), and the panel shows it as `$ —`, not yet recorded. A budget cannot limit a Codex-only run. `belay agents` shows the effort it was given, but `belay agents` and `belay receipts` show no model for it: belay keeps the model it asked for, not the one Codex used. Its token counts across resumed turns may be counted twice; this is not verified.
- The one-writer-per-tree rule is only partly enforced for Codex. A Codex worker cannot take a task in a tree where another worker holds a work lease, but between a Codex worker's release and belay's commit of its tree no lease is held, so another worker could take a sibling task in that gap.
- A Codex worker whose working folder is the project root can write the project's `.belay` folder. Give Codex workers a task tree.
- A fix for a merge conflict or a failed merge check in Codex work goes to a Claude Code coder.

Codex support has had far less use than Claude Code support.

## Clean-up and recovery

- **`belay worktree prune` only recognises work merged into a branch the run merged into (its integration branch, or yours), or landed on the ref you name with `landed_on`.** Work that landed another way, such as a squash pull request with no `landed_on` set, is kept; `belay worktree remove <task-id>` removes it.
- **A crashed run leaves its worktrees**, and reads "never ended" in status, until the next `belay run` in that project, which cleans up its trees and records its end once it can prove the run's processes are gone. `belay worktree prune --yes` removes the trees sooner.
- **An old run cannot be resumed with its orchestrator's conversation.** Start a new run. Its branches and kept worktrees stay.
- **Starting a run again with the same run id** is refused once that run has ended or holds tasks. `--continue` starts it anyway, and then the first launch's `run.json` is overwritten and the new orchestrator is not told what the run holds. A crashed run with no tasks is taken over without the flag, but needs `--continue` once another run has recorded its end.
