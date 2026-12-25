# Changelog

## 0.7.0

belay now runs its agents on your own Claude Code setup by default. The
orchestrator and the Claude Code workers load your settings, plugins,
skills, hooks, MCP servers and instruction files, as a session of your
own does. belay settings worker_surface locked brings the fixed launch
of earlier versions back.
New settings leave single tools, servers, plugins or files out. The
default models are Opus 5.6 and Sonnet 5.6, which need Claude Code
2.1.354. Headless runs say when they pause, why they failed and how to
go on, and no longer end while the orchestrator's own background work
runs. Checks run in Git's bash, a check that plainly reinstalls packages
no longer empties your node_modules, and work is judged with your own
line-ending settings.

Upgrade note (from 0.6.1)
- update Claude Code to 2.1.354 or later first. belay refuses an older
  one for every worker and for both kinds of orchestrator (the floor was
  2.1.280). This holds for a run that uses only Codex workers too,
  because the orchestrator is always Claude Code. belay doctor now reads
  the installed version and says "not ready to run" when it is too old
- end open runs before you upgrade
- install with this line, on npm 11 and 12:
  npm install -g --allow-git=root github:aschwa1012/belay#v0.7.0
  npm 12 refuses the old line, without --allow-git=root, with EALLOWGIT
- the store needs nothing from you. The schema version stays 3. 0.7.0
  adds one nullable column to the run row (background_hold) the first
  time a store owner opens the store. A store 0.7.0 has written still
  opens and reads in 0.6.1
- the default models changed: Opus 5.6 for the orchestrator, reviewers,
  researchers and the archive review, Sonnet 5.6 for coders and testers.
  They cost the same per token as the 5.5 models. On a Claude Enterprise
  plan both are off until an administrator turns them on; until then set
  the 5.5 models, for example belay settings agents.coder.model
  claude-sonnet-5-5 and belay settings agents.reviewer.model
  claude-opus-5-5. A model you had set stays
- belay now states effort medium for coders, testers, Claude Code
  workers with no type and the headless orchestrator, which had no
  stated level before. Reviewers and researchers stay at high. A level
  you set wins, and an interactive orchestrator keeps your own level
  unless you give it one
- worker_surface defaults to "pass" (it was "locked"). If you never set
  it, your next run loads your own setup: your hooks run in every agent,
  your plugins and MCP servers start in every agent, and your global
  CLAUDE.md applies to all of them. To keep the old launch in a project:
  belay settings worker_surface locked. For one agent type: belay
  settings agents.<type>.worker_surface locked. belay's own clean-up
  jobs and Codex workers launch locked whatever the setting says
- your own hooks and plugins now run in belay's agents too, once for
  each agent and several at the same time. Look at what they do before
  your first run: a hook that sends a message, or a plugin that starts a
  server, does so in every agent. workers.exclude leaves single plugins
  out; belay has no setting that leaves out single hooks
- an API key in your Claude Code settings (apiKeyHelper, or a key under
  env) now gets every Claude Code worker and every headless orchestrator
  refused at its start: belay runs on the subscription, and the old
  default never loaded those settings. Remove the key from your settings
  or your environment, or start the run with --allow-api-key, which
  bills that key. A locked agent does not load it. An interactive
  orchestrator is not refused and uses the key
- check your config for agents.<type>.tools. That limit does not apply
  to a worker that runs on your own setup, so with the new default it
  stops working: a type you had held to a few tools gets all the
  built-in and MCP tools of your setup, except its deny_tools and the
  tools that start agents or message sessions. belay run says so once at
  its start ("your tool limits do not apply to these Claude Code
  workers: ..."). To get the limit back: belay settings
  agents.<type>.worker_surface locked. To keep your setup and leave out
  single tools, name them in agents.<type>.deny_tools
- a run carried on with --continue after the upgrade: the workers it
  already had stay locked while the config does not set worker_surface.
  The orchestrator and new workers launch on your setup
- if you had already set worker_surface "pass", the same line now
  reaches reviewers, researchers and both orchestrators too, and
  agents.orchestrator.worker_surface, which 0.6.1 accepted and ignored,
  takes effect. A coder now starts in its task's tree instead of a
  folder of its own. belay no longer freezes your global CLAUDE.md:
  Claude Code loads it itself. The copies 0.6.1 made stay in .belay as
  instructions-<run id>-global.md until you delete them
- a researcher in pass mode can run commands (Bash, PowerShell, Monitor)
  and has no Edit, Write or NotebookEdit. It is asked to change nothing,
  not prevented: see the known limits. A locked researcher is unchanged
- a headless run whose orchestrator's last turn failed (a usage limit,
  an outage, an expired login) now exits 1, also when every task it made
  is done. It exited 0 before. A script that reads the exit code sees
  the difference
- a headless run stays open while a background subagent or shell command
  of its orchestrator runs, for at most 30 minutes from that work's
  start, or until timeout_ms or a stop. A server or watcher the
  orchestrator leaves running used to be ended about 10 seconds after
  its last turn; it now holds a run with no timeout_ms for up to 30
  minutes
- merge commits belay makes are titled "Merge branch '<branch>'" with
  the commit's subject after it, where they said "belay: merge task <id>
  (<branch>)". A script that looks for the old title finds nothing
- the orchestrator prompt templates are rewritten and carry
  <!-- belay-prompt 0.7.0 -->, so belay run reports a prompt_file copied
  from 0.6.1 or earlier as older. Make a fresh copy with belay prompt
  --interactive (or --headless) --out <file> --force and re-add your own
  text. Two placeholders are new, {{docs_dir}} and {{auto_memory_line}};
  a copy without them still runs
- going back to 0.6.1: it refuses, at run start, a belay.config.json
  that holds workers.exclude, workers.connectors, or an exclude,
  connectors or deny_tools under agents.<type>, and names the key. It
  also refuses a 5.6 model under memory.scrub_model or
  memory.archive_review_model. Remove them first. It cannot relaunch a
  worker 0.7.0 spawned in pass mode (tools_record_invalid; a stop still
  works)

Added
- pass mode for every Claude Code agent. Reviewers, and any worker on a
  review task, read only your user-level settings, so nothing in the
  tree they judge loads (no CLAUDE.md, .claude/settings, .mcp.json,
  skills or agents from it); they get the project's CLAUDE.md as it was
  when the run started. Both orchestrators, headless and interactive,
  run on your setup and keep Claude Code's auto memory as you have it
  set. Workers never have auto memory
- agents.<type>.deny_tools: built-in tools a worker type leaves out in
  pass mode. Built in: Edit, Write and NotebookEdit for a researcher,
  nothing for the other types
- workers.exclude, and agents.<type>.exclude, which adds to it: lists of
  tools, mcp_servers, plugins and instructions a pass-mode agent leaves
  out. An excluded MCP server is not started. The lists of
  agents.orchestrator reach both orchestrators
- workers.connectors, and agents.<type>.connectors, which replaces it
  for that type: the claude.ai account connectors (mail, chat, calendar,
  files) a pass-mode worker may have, by name. None unless you name
  them. The headless orchestrator reads only
  agents.orchestrator.connectors; the interactive one is your own
  session and keeps yours. worker_spawn takes connectors, which can only
  narrow the list (E_CONNECTOR_NOT_ALLOWED otherwise)
- in pass mode a spawn's allowed_tools narrows the built-in tools
- what an orchestrator's session had is in the run's run.json, as
  orchestrator.surface_record
- git-ignored Claude Code files (CLAUDE.md, CLAUDE.local.md, .mcp.json
  and .claude at the top of the repository) are copied into each new
  task tree, so a worker has them there. Files named like secrets are
  left out. When coders or testers run in pass mode, the start of a run
  names such files that have uncommitted edits, or are neither committed
  nor ignored, since the trees do not have those changes
- belay notices and the panel say when a task's work changes files that
  steer an agent (CLAUDE.md, AGENTS.md, .mcp.json, .claude), with the
  git command that shows the change, and the orchestrator is told.
  Nothing is stopped
- belay notices and the panel say when files changed while a researcher
  ran commands. They do not say who changed them
- the panel lists merges that are still open: one prepared for a branch
  you have checked out, and one that conflicted or failed
- belay status says when background work of the orchestrator holds a
  headless run open, what it is, and when belay stops waiting
- a headless run prints one line when it is paused: why, and the command
  that resumes it
- the end of a run names finished tasks whose work was to be merged and
  is not on the run's branch
- belay run says in one line when disableAllHooks in your or the
  project's settings switches hooks off, because belay's own guards are
  hooks and are then off too
- belay run --interactive can start in manual, plan or accept-edits
  mode. Switching the mode with Shift+Tab before the first message used
  to end the session

Changed
- a coder or tester in pass mode starts in the tree of its first task,
  so Claude Code loads that tree's CLAUDE.md, rules, settings, hooks,
  servers and skills itself. It stays there for later tasks, works in
  other trees by full path, and is told which instruction files differ
- in pass mode belay's effort level for a worker or the headless
  orchestrator wins over CLAUDE_CODE_EFFORT_LEVEL in the env block of
  your settings. In your own interactive session yours wins
- a run that ends on its own waits for a git call belay is running, such
  as a merge or a worktree change, instead of cutting it off. A stop or
  Ctrl+C during the wait ends it at once
- the guides now say that a budget pause comes once the cost of finished
  turns reaches 90% of the limit, so one long turn can pass the limit
- workers given a task to build are told that node_modules in the task's
  tree is a link to yours, and never to run npm ci there
- the orchestrator prompts are easier to read: a word list at the top,
  the wake codes explained once, everything that keeps a headless run
  open in one list, and a section on the worker surface settings
- Claude Code workers now refuse messages from your other Claude
  sessions. Before, such a message gave a running worker a turn and it
  acted on it. A worker in pass mode with workers.allow_subagents: true
  can still receive them, and so can the orchestrator
- settling a held note in the panel: after archive, release or reoffer
  you pick a reason from buttons instead of typing it. Text typed there
  could reach the prompt and be sent. The confirm button comes after the
  reasons, so a repeated Enter does not settle the note. For a reason in
  your own words the panel shows the belay memory held settle command
  and copies it
- starting the archive review from the panel, which costs money, takes a
  button of its own that appears after you ask. An Enter held after you
  settled a note could start a review before
- in the panel's Memory menu, and at the button that starts the archive
  review, a second press within a second of the first does nothing and
  says so. An Enter held after archiving a note could change a memory
  setting before

Fixed
- on many Windows machines the first bash on PATH is Windows' launcher
  for Linux, and every check written with bash failed although the work
  was right. belay's checks now use the bash of your Git install
- a task check or merge check that ran npm ci, a yarn or pnpm install,
  or rm -rf node_modules went through the link in the tree and emptied
  or changed your own node_modules. belay now removes the link first
  when it recognizes such a command
- a task tree in which npm install had made a real node_modules folder
  could not be removed, with --force either, so full copies piled up
- core.autocrlf and the other line-ending keys set in your own or the
  repository's git config lost to the system's when belay judged work.
  Right work could be refused at the merge, and a change of line endings
  only was left out
- an unchanged submodule could be listed as uncommitted work for the
  same reason
- the check that a worker stayed within the files it owns could name
  files nobody had touched, when git had converted their line endings at
  checkout
- background work the headless orchestrator had started was killed when
  its turn ended, and the run exited 1
- a wake that a UserPromptSubmit hook of yours blocked was recorded as
  delivered. belay now records the drop, sends a halt, a death or a done
  once more, and says a wake dropped for good on the panel's status line
- a run whose process died while it was paused could not be resumed
  after belay run --continue. It now stays paused until belay resume
- a repository with a commit-msg hook that enforces a format refused
  belay's merges. The message now starts as git's own does, which such
  hooks usually let pass
- the panel wrote "NOTICES none" when it had not been able to read them.
  It now says what was not read and what to do, and belay notices
  answers what it can
- a hold in a headless run's run.json could carry the wrong turn number
- when a plan has no review step and the orchestrator merges the work
  itself, belay no longer keeps reporting the run as stalled, and it
  sends the done message
- a fine-grained GitHub token (it starts with github_pat) that stood on
  its own in a note was stored as it was. It is now removed, like other
  GitHub tokens

Known limits
- belay is not a sandbox. Your hooks, plugins and MCP servers run in
  every pass-mode agent as they do for you. A deny list names built-in
  tools only: an MCP tool of your own that edits files is not denied
- a researcher in pass mode can run commands, and a command can write
  any file and reach the web. belay asks it not to and reports files
  that changed meanwhile; it does not prevent it, and does not see every
  change (a git-ignored file, for one). To go back: belay settings
  agents.researcher.worker_surface locked
- when hooks are switched off (disableAllHooks), belay's guards against
  pushing, git stash, killing processes by name and starting other
  sessions are off for pass-mode agents, and an interactive orchestrator
  in pass mode has no belay panel and is not told when a worker finishes
  or fails. belay does not switch hooks back on
- "merge_into": "allowed" in a run spec lets the orchestrator merge into
  any branch of yours without asking, not only the one your brief names
- a pass-mode worker stays in its first task's tree. A hook of your
  project that acts on "the project folder" then acts on that tree, also
  while the worker works in another
- deny rules in your project's Claude Code settings reach coders and
  testers in pass mode. A rule written with ./ covers every task tree;
  one that begins with a single slash covers only the tree the worker
  started in. Neither covers your own checkout: a worker can still read
  a file there, such as .env. Reviewers and locked agents do not load
  the project's rules at all
- agents of one run can follow different versions of CLAUDE.md while you
  have uncommitted edits. Coders and testers in pass mode do not see the
  edits. Reviewers and locked agents get the file as it was on disk when
  the run started. An orchestrator in pass mode reads it from disk when
  its session starts. Commit it before you start a run
- a single skill cannot be left out. Leave out the plugin that brings it
  under plugins in workers.exclude, or the Skill tool under tools, which
  takes all skills away
- agents get only part of your shell's environment, so an MCP server or
  hook that reads a key from the shell can fail in a run. Checks and git
  hooks get all of it, keys included. docs/known-limits.md says how to
  give a server its key
- an account connector belay has not seen before costs a worker one
  extra start, and refuses the start of a headless orchestrator; the
  message says how to deny it
- an interactive orchestrator in pass mode is not checked for an API key
  set in your own Claude Code settings
- belay does not see, review or remove what a pass-mode orchestrator
  writes to auto memory
- a worker that runs npm ci in its tree still empties your own
  node_modules: it is told not to, not stopped. belay recognizes a
  reinstalling check by its text only, and misses one inside a script
  file
- a default Next.js 16 project does not build in a task's tree; next
  build --webpack does
- an ended run cannot be resumed. A run started again is not told what
  the first one did
- do not stop a paused run you want to carry on. A headless run that was
  paused with workers parked, ended with belay stop and started again
  with --continue stays open and prints nothing. Use belay resume
  <run-id> while it is paused (with --budget <usd> after a budget
  pause). If it is already stopped, start a new run under another run
  id; docs/known-limits.md has another way
- a crash can leave handed-back work unchecked. If a run crashes after a
  worker hands its task back and before belay has checked it, --continue
  does not check it: the task stays released, nothing reviews or merges
  it, and the run can end with exit code 0. The work is still on the
  task's branch. docs/known-limits.md says how to have it checked
- when belay restarts a worker that died during a planned task and it
  hands back within about 30 seconds, belay can give it the same task
  again, or stop it and wake the orchestrator for nothing. No work is
  lost
- a run often leaves its workers' temp folders behind under
  %TEMP%\belay\<run-id>, also when it ends well. They can hold copies of
  project files and the output of commands. A later run removes them
  once they have been idle for a day, or delete the folder yourself when
  that run has ended. The parked workers of a paused run keep theirs on
  purpose
- the exit_code line of the receipt is the orchestrator's own. It can
  say 0 when belay run exits 1, for example after a failed turn: a
  script should read belay run's exit code or the ended_by line
- with a budget set, the levers line of the receipt lists cost_ledger as
  different from the defaults, although you did not set it: a budget
  turns it on
- if a row above leaves the panel while it asks whether to start the
  archive review, a new press of Enter can, rarely, still start it. In
  the Memory menu two presses more than a second apart change a setting
- a worker still shows up in the list of your Claude sessions. A session
  that sends it a message is told that the message is in the worker's
  inbox, although the worker refuses it. By Claude Code's documentation
  the same holds for a hook or script of the worker's own that posts to
  its session's socket: the message is dropped (not tried)
- belay's merge commits do not follow a rule your project has for commit
  subjects: belay cuts the subject at 100 characters and adds no type
  prefix
- a reviewer's quote about a note is stored as written, with any token
  in it, and notes already stored are not changed. If a token may have
  been written into a note, revoke it
- docs/known-limits.md has the full list, with what to do for each

## 0.6.1

A worker can run on your own Claude Code setup, and a run can bill an
API key when you say so. Setting worker_surface to "pass" launches a
builder worker with your settings, plugins, MCP servers and skills (the
default stays "locked"), and belay receipts shows what each worker's
session had. belay run --allow-api-key opts one run in to API-key
billing. A task that depends on another is cut from that task's work,
the orchestrator's task list is compact so a large run no longer
overflows it, work that landed by a squash pull request can be named
with landed_on so its tree is removed, and a worker gets up to five
matching notes at task start. belay run refuses a run id that has ended
unless you pass --continue. The compaction trigger compact_at_tokens is
removed.

Upgrade note (from 0.6.0)
- end open runs before you upgrade. The worker tool list changed (three
  old memory tools are gone), and a run left open across the upgrade can
  have a worker launch refused by the launch check of 0.6.0
- the store needs nothing from you. The schema version stays 3. 0.6.1
  adds four nullable columns, three on the worker row (bg_running, a
  flag for a background command; surface, the session record; and
  api_key_source) and one on the run row (api_billing), and adds them
  itself the first time a store owner opens a 0.6.0 store; no row is
  rewritten. A store 0.6.1 has opened still opens in 0.6.0: the schema
  version is unchanged, so it is not refused, and 0.6.0 does not read
  the new columns. A 0.6.0 build that writes a worker or run row may
  not keep their values, and moving back is untested
- the first-message notes index lists up to five matching notes
  (index_max_notes defaults to 5; it was 3). The byte bound of the index
  is unchanged and still drops whole notes that do not fit. A spec or
  config that sets index_max_notes keeps its value, and a run attached
  again keeps the value it started with
- compact_at_tokens was removed. In a spec, null is ignored with the
  warning "compact_at_tokens was removed and is ignored (headless
  sessions compact on their own); delete the key", printed by belay run
  as "belay: warning: ...". Any other value refuses the run before it
  starts: "compact_at_tokens was removed and cannot be turned on
  (headless sessions compact on their own): delete the key". In the
  config file or a stored run the key is not read and nothing is said.
  The --compact-at adapter flag, the queued flag on a delivery
  (delivered.queued), the queued_dropped fact in status and wait answers
  and the compactions line of belay receipts are gone: a script or a
  copied prompt that reads them gets nothing
- belay run --continue: a run id that has ended, or that already holds
  tasks, is now refused ("run <id> has ended and holds 3 tasks: to carry
  it on, start it again with --continue; otherwise use another run_id
  in the spec") and exits 1 with nothing written. Pass --continue to
  carry the run on as before. A run id whose earlier start never ended
  and holds no task is still taken over without it. The default run id
  is fresh for every start, so an ordinary run never meets this
- --allow-api-key and BELAY_ALLOW_API_KEY=1. Before, a Claude Code
  session that reported an API credential was refused and belay removed
  ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN from every launch. That
  is still the default and nothing changes without the opt-in. With
  belay run --allow-api-key, or BELAY_ALLOW_API_KEY=1 in the shell that
  starts belay run, the run's Claude Code sessions, orchestrator
  included, receive those two variables and the start check accepts any
  credential source a session reports. belay run prints one line on
  stderr before any session starts, naming where the opt-in came from
  and which credential variables are present (names only, never a
  value). Each worker row records the source its session reported, the
  run row records the opt-in, and belay status shows both while belay
  agents shows each worker's source. Only the person who starts belay
  run can opt in: allow_api_key in a config file or a spec is refused
  by name ("allow_api_key cannot be set in a file: start the run with
  --allow-api-key"), and a process inside a worker's session, or inside
  a run that already opted in, honours neither the flag nor the
  variable.
  Base-URL redirects, other vendors' keys and Codex launches stay
  scrubbed either way
- landed_on (new): a ref you keep current, such as origin/main, given
  as landed_on in a run spec, run.landed_on in belay.config.json or
  belay worktree prune --landed-on <ref>. Work counts as landed when its
  head is an ancestor of the ref, merging it would change nothing, or
  its combined patch equals one commit of the ref byte for byte apart
  from line endings. A landed tree is removed like a merged one. With
  no landed_on set nothing changes, and belay never fetches
- the orchestrator's task_list answer is compact by default. A finished
  task with nothing left to do is one short row, and when the answer is
  still long the oldest finished rows are left out and named by id
  (settled_left_out), then the oldest other rows are cut to a stub
  (stub: true) until it fits. A caller that read the full list must now
  ask for what it needs: task_ids returns any task whole, and view
  debug returns the core's answer as it is. belay tasks, the panel and
  every other reader are unchanged
- worker_surface is a new setting, "locked" (the default) or "pass",
  at the top of the config or per agent type
  (agents.<type>.worker_surface), and workers.allow_subagents is a new
  setting, false by default. belay settings lists both. With "locked"
  nothing changes. "pass" launches a Claude Code worker that is not a
  reviewer or researcher, and whose task is not a review, on your own
  setup: your settings, plugins, skills, hooks, MCP servers and built-in
  tools, with claude.ai account connectors turned off. What stays: the
  subscription check, the version floor, the permission mode, belay's
  own MCP server with exactly its own tools, and the home-folder
  working directory. Reviewers, researchers, a worker on a review task,
  stage jobs and Codex workers keep the locked launch, so a reviewer
  sees only what belay gives it. The tools that start agents or message
  other sessions (Agent, Task, Workflow, SendMessage, ListAgents,
  TeamCreate, TeamDelete, RemoteTrigger, CronCreate, ScheduleWakeup)
  are denied to a pass worker. workers.allow_subagents: true lifts that
  denial
- a worker's shell can no longer start its own Claude Code or Codex
  session (claude -p, claude --print, codex exec and the like): the
  guard hook refuses the command in Bash and PowerShell, in every
  Claude Code worker in either surface (a Codex worker has no guard
  hook), because belay has no row, budget or stop for such a session.
  workers.allow_subagents: true lifts the guard
- the instructions: with any agent set to pass, belay freezes your
  global instruction file (CLAUDE.md in your Claude Code config folder)
  at run start and gives it after the project's, to workers and both
  orchestrators, also on a resume; belay status names the file. With
  nothing set to pass, belay reads and copies nothing
- allow_commit_attribution now also reaches belay's settings file for
  workers and both orchestrators: with it on, your own attribution
  settings apply (off stays off, your own text is used, no setting
  leaves Claude Code's default, and a file belay cannot read keeps it
  off). Off, the default, the file is as before
- the orchestrator prompt templates changed and now carry
  <!-- belay-prompt 0.6.1 -->, so belay run reports a prompt_file copied
  from 0.6.0 or earlier as older. Make a fresh copy with belay prompt
  --interactive (or --headless) --out <file> --force and re-add your own
  text. What changed in each template since 0.6.0:
  - both: the sentences about a delivery no longer mention a queued
    delivery ("If delivered.sent is false" where it said "delivered.sent
    and delivered.queued are false", twice in the headless prompt and
    once in the interactive one), and the sentence on status no longer
    says it shows queued messages that were dropped
  - both: the sentence on reading task_list says a finished task that
    needs nothing is one short row, how the oldest rows are named by id
    or cut to a stub, and that task_ids gives any task whole
  - both: a sentence says a build or review spawn in a plan may name
    the worker's model and effort
  - both: the sentence on the done wake says the head's checks passed,
    "or you lifted its halt by hand; the wake says which check was not
    re-run"
  - interactive: the sentence on a merge awaiting approval says the
    request expires when the run ends and the work then stays on the
    integration branch
- refusals and texts a script could match that changed: the new
  --continue refusal and the allow_api_key refusal above; a worker's
  call to memory_timeline, memory_list or memory_delete now fails
  E_ROLE with "is no longer offered to a worker: memory_search finds
  rows, memory_retrieve opens one by id"; the failed-review wake of a
  self-review reads "Step review failed: E_SELF_REVIEW: reviewer <id>
  cannot judge its own work; spawn or assign another reviewer. Halted."
  where the error's long text was cut off at its size bound (it still
  begins "Step review failed: E_SELF_REVIEW:"), and a reviewer that
  died or whose work has no tree gives "Step review failed: <cause>.
  Spawn or assign another reviewer." or "... Assign a named reviewer.";
  the done wake after a halt lifted by hand reads "halt lifted by
  hand, <check names> not re-run" where it said "checks passed"; belay
  stop words a worker whose process was gone differently (see
  Changed); a merge into your branch that is refused for a dirty tree
  now names up to three of the uncommitted paths

Added
- belay receipts <run-id> prints one line per Claude Code worker: its
  tool count, how many MCP servers, plugins, skills and agents it had,
  its setting sources and the size of its first call. --json carries
  the whole record: the built-in tools, each server and its status, the
  plugin, skill and agent names, the denied tools, the memory paths
  Claude Code reported, and the names (never the values) of your hook
  events and env keys. A worker row holds it in its surface column (1
  to 3 KB per worker, lists cut at fixed caps with the cut lists
  named). A list a Claude Code version does not report is left out. A
  Codex worker has no record
- a build or review spawn in a task's plan can name model and effort
  (build: { spawn: { agent_type: "coder", model: "<id>", effort:
  "high" } }). They are checked as worker_spawn checks them and reach
  every step that starts that worker, including a relaunch and a
  replacement. Tasks that share a build label must name the same model
  and effort. A plan that names neither is unchanged
- belay run, belay init and belay doctor treat a run with memory off
  (notes off and no first-message index) as needing no embedding model:
  the run starts without it, the receipt says why (embedder.skipped), a
  doctor check no longer counts a missing model as blocking and init no
  longer lists the download

Changed
- the README is now a short introduction. Every caveat moved to
  docs/known-limits.md, grouped by topic, and the package now ships
  that page and CHANGELOG.md
- a task that depends on another is cut from that task's work. Under a
  plan that does not merge (integrate: null), a task with one finished
  dependency, where neither plan merges, had its tree cut from the
  repository's head and was built without the code it depends on. It is
  now cut from the dependency's branch. A plan that merges is unchanged:
  the dependent is cut from the run's integration branch, and a
  dependent whose own plan merges is never cut from an unmerged branch
- the orchestrator is woken once when you stop a worker with belay
  worker stop: "belay: worker <id> was stopped by the operator after N
  finished turns; it takes no more turns unless restarted." Before, it
  found out from an error on its next call to that worker. A stop the
  orchestrator asked for, a restart, the plan retiring a worker, the
  idle close, the close of the run and a pause wake no one. belay worker
  stop --kill gives this wake and no death wake
- the wake for a review that cannot go ahead (the reviewer wrote the
  work, died or has no tree) names the reviewer, keeps the cause and
  says what to do, within the same size bound; a re-review says to
  integrate once it holds
- a worker waiting on its own background command, while it still holds
  its task, counts as busy for the stall check, the stall reminder and
  the headless idle close, for at most 30 minutes from the command's
  start. Before, it read as idle: the orchestrator was woken needlessly
  and a headless run could close under it. A worker that handed back its
  task and left a command running still reads as idle. belay agents and
  the status line still show such a worker as idle
- when a run ends, its still-pending merge requests are closed as
  expired, with a reason. They drop out of belay pending (belay pending
  --all still shows them), belay approve cannot use them, and run.end
  lists them in merges_expired. The answer the orchestrator gets for a
  merge awaiting approval says the request expires when the run ends and
  must not be offered to you afterwards. A pause closes nothing
- a halt that the orchestrator lifts by hand (an integrate with
  evaluate: false and a check of its own, after a merge failed its
  checks) is no longer reported as "checks passed". The done wake says
  "halt lifted by hand, <check names> not re-run", the closing report
  says the failed check was not re-run, and the needs-a-look line still
  reads the head as red. Nothing is refused and the halt lifts as before
- the needs-a-look line at the end of belay run also reports a red head:
  the newest merge that moved the run's integration branch failed its
  checks and no later merge passed them, naming the task belay blames
  when it knows one. The receipt's attention block carries it as
  red_head. The exit code is unchanged. A later merge whose checks pass
  clears it
- belay worktree merge, your override, now prints what it went over,
  after the merged entries: "review at merge: a held; b held, but not
  for fix f9; c refuted by w7; d review not decided; f not reviewed",
  and "the run's merge checks were not run" when they were not. It
  prints nothing for a call that only hands back a merge the run's plan
  already made. The merge, its exit code and --json are unchanged
- belay init ends with what to commit before your first run:
  belay.config.json, .gitignore (named only when init changed it) and
  belay-spec.json if you made one, and that .belay/ is not to be
  committed. A merge into your own branch refused for uncommitted files
  now names up to three of them, and never lists the run store
- belay worktree prune, the clean-up at the end of a run and the one at
  the start of the next print "belay worktree remove <task-id>" beside a
  tree they kept as not merged. The start-of-run line no longer says
  prune removes every tree an earlier run left behind
- belay stop words a worker whose process was gone by the time it looked
  as one sentence: "worker w-5 pid 13: its process had already ended
  when the stop checked its workers; nothing recorded its exit", or
  "ended by this stop's kill of the orchestrator's process tree;
  nothing recorded its exit" where it printed three facts that read as
  a contradiction. The --json receipt is unchanged
- a reviewer's notes keep their evidence paths: a Claude Code reviewer
  has no tree of its own, so belay now uses the live tree of the work
  its task depends on, when that is exactly one tree. Before, a path the
  reviewer gave as an absolute path was dropped from its note, a false
  "the worker row names no worktree" was recorded, a file citation
  against its note could never uphold it, and its closed row had no
  head.
  Several trees or none are as before. The reviewer still loads nothing
  from the tree it judges

Fixed
- a git trace file left in the temp folder: when the orchestrator's
  session ended while belay was creating a worktree or merging, the
  adapter exited before git's call returned and the file stayed.
  belay now removes the files of its live git calls when the process
  exits
- an interactive run no longer ends at start on a Claude Code that
  ships the claude-platform plugin built in: belay switches it off

Removed
- the compaction trigger: the compact_at_tokens spec key, the
  --compact-at adapter flag, the queue of messages held for a worker
  while it compacted, the queued flag on a delivery, queued_dropped in
  status and wait answers and the compactions line of belay receipts.
  Claude Code sessions compact on their own, and belay still reads their
  compaction events and shows a compacted worker. A message sent while a
  worker compacts goes straight to it, as it did without the key. The
  "queued message can be dropped" limit of earlier releases is gone
- memory_timeline, memory_list and memory_delete are no longer listed to
  workers (the default worker listing drops from 8 tools to 5, 3244 to
  2451 bytes). The core methods and the belay memory commands stay

Tests and CI
- tests that repeated a proof another test gives, or tested a stated
  limit, were removed, and about 40 review-round test files were folded
  into the files they belong to. No product code changed
- tests of the removed compaction paths went with them

Known limits
- pass mode: a spawn's allowed_tools narrows no built-in tool; a pass
  worker given a review task keeps its running process and relaunches
  locked after it ends; a pass worker outside a home folder loads the
  tree's own instruction file and also gets the frozen copy of the
  project's; the frozen copy of your global instructions, like the
  project's, stays in the run's data folder, so keep that folder out of
  version control, and a top-level pass with every type set back to
  locked still makes the copy; the denied-tool check matches exact tool
  names, so a tool a Claude Code upgrade adds is not denied until named;
  your own hooks, plugins and servers run as they do for you. Pass
  launches were checked against the test executable and earlier
  measurements of the same flags, not a live Claude Code session; if
  rewriting a worker's launch files fails when its mode changes, the
  next launch is refused with an error that names the settings file,
  not the failed write; the size of the frozen global instruction file
  is not bounded
- the surface record is what the session reports about itself; its first
  call size covers the latest launch only, null after a resume or
  restart until that launch's first turn ends
- the guard against a worker's shell starting a session is a textual
  net: a script written to disk, a command built at run time, an alias,
  or a substitution inside double quotes escapes it. start "" claude -p
  and Start-Process with its arguments as one quoted string are not
  caught, codex "prompt" with no subcommand is not caught, and claude
  --debug mcp list is refused
- allow_commit_attribution: a project's own .claude/settings.json
  attribution is not read, your attribution text is written into the
  worker's settings file under belay's data folder, and memory stage
  jobs do not get it
- API-key billing: the orchestrator of a run without the opt-in can
  start a nested run with the flag, though its environment holds no key
  and a default run refuses a login that reports one; the billing record
  on a run can be rewritten by a local process that claims the
  operator's role, though it cannot turn billing on; an interactive
  orchestrator does not report its credential source and status says
  so. A run that sets ANTHROPIC_API_KEY without the opt-in is not
  refused: belay removes the variable and the session runs on your
  login
- the dependent task's tree: a dependent whose tree the orchestrator
  makes at task creation is still cut from the repository's head; it is
  cut when the dependency is done, possibly before its review, so a
  later fix to the dependency is not in it; and when the dependency's
  tree and branch were removed its build now fails, where it was built
  from the head; merging both tasks by hand into a new branch needs an
  explicit base
- a reviewer's notes: a home builder whose own tree was removed while
  its dependency's tree is still live resolves to the dependency's
  tree, and a review whose task depends on work in two different trees
  still records no tree for its notes and head
- the failed-review wake: after another reviewer holds a re-review, the
  orchestrator's own merge of the fix does not lift the halt, and a
  very long cause is cut to its start and end
- a red head halt lifted by hand: a check whose command was changed
  before it ran again reads as passed once any later merge with task
  checks is green, a later merge made with evaluate: false makes a red
  head read as not red, and a merge of several tasks that stops on a
  conflict after earlier work landed and failed its checks is not
  counted on the needs-a-look line. A merge into your own branch is not
  counted as the run's head. A done wake that runs short of room drops
  the "halt lifted by hand" clause, and never falls back to "checks
  passed"
- belay init and the dirty-branch refusal: if the configured data
  folder and the folder on disk differ only in letter case, the run
  store's paths are listed among yours, and the refusal for the run's
  integration tree keeps its old wording without paths
- belay worktree merge: a run whose id is literally cli has its merge
  checks run on every hand merge, and "refuted by" names the reviewing
  worker's id
- pending merge requests at run end: an approval given while the run is
  closing is recorded and never used, and a later belay approve says the
  request expired only while another run is open
- a worker waiting on a background command is marked busy for up to 30
  minutes from the command's start, not from its last output, and also
  when store reads keep failing
- the git trace file: a process that is killed, or ended by Ctrl-C or a
  closed console, runs no exit handler and leaves the file until a later
  belay command that runs git removes it, and a git command that starts
  after belay exited can write it again
- an operator's stop is announced when an interactive orchestrator runs
  belay worker stop through its own shell, a stop that lands before a
  worker's death is recorded reads as stopped, and no test shows the
  wake reaching a real orchestrator session
- landed_on: the merge check runs the merge drivers your repository's
  config names, so a driver such as merge=ours can make work read as
  landed; a change that only switches line endings can match a commit
  that reverses it; in a repository with SHA-256 object ids the patch
  comparison never matches (the other two checks still work); the checks
  of one clean-up stop after ten seconds, trees not reached are kept and
  that is said once; prune still does not recognise a squash merge
  unless landed_on names the ref
- a plan spawn's model is not checked when the task is created: a
  mistyped id fails when the worker starts; tasks that share a review
  label get the first reviewer's model
- the compact task list: at 400 tasks the answer is still 23 to 40 KB
  with every open row a stub, a stubbed row needs one more call to read
  in full, and under a states filter the state of a task's dependency
  may not be in the answer
- belay run --continue still overwrites the earlier launch's run.json
  and does not tell the new orchestrator what the run holds, and
  --continue on a run id with no earlier run starts a fresh run without
  saying so, and a crashed run with no tasks, which a start takes over
  without the flag, needs --continue once another run has recorded its
  end
- a run with memory off: doctor reads the configuration only, so a spec
  that turns notes on over a configuration that turns them off is
  refused at the model check; with notes off and a heavy retrieval
  profile set the heavy models are still warmed; the first legacy
  memory call in such a run loads the model inside the call
- a worker's notes index of five notes: whether the fourth and fifth
  notes help a worker has not been measured, and a note dropped for the
  byte bound is not announced to the worker
- belay worktree prune after a cut or failed clean-up can list a tree
  with uncommitted changes, which belay worktree remove refuses without
  --force, saying so
- right after the upgrade, until the next store owner starts, a read
  opens its copy of the store twice, because the stamp of the build that
  last wrote the store differs: about 50 ms slower with a 70 MB log
- a worker session left open across the upgrade keeps its old tool list
  until it is relaunched; a call by a removed name is refused with the
  remedy
- a later built-in plugin that belay does not know ends an interactive
  run at start, with a message naming it: update belay, or name it
  false under enabledPlugins in your own Claude Code settings
- carried from 0.6.0: the limits listed under 0.6.0 still apply, and so
  do those it carried from 0.5.3 and 0.5.0. Three limits of earlier
  releases are gone: a message held while a worker compacts can be
  dropped, a worker waiting on its own background command reads as
  idle (belay agents and the status line still show it so), and a hand
  merge says nothing about the review it skipped

## 0.6.0

A run says what it cost and what needs a look, and belay carries less.
belay run ends by printing one cost line and, when something needs it,
one "needs a look" line. A Codex worker's cost is shown as not priced,
never as $0. Workers get the project's uncommitted CLAUDE.md and
CLAUDE.local.md. A planned run merges all its ready work in one call and
checks the result once, and a plan's merge gets as long as its checks
need. A run killed by a restart or a crash has its end recorded by the
next belay run, and belay stop says why it cannot reach such a run. The
orchestrator can list and message other Claude sessions, and a worker
launch is refused when its belay tools are not the adapter's own. Five
commands, the knowledge agent, the stored resume document and the
memory that came before notes are removed.

Upgrade note (from 0.5.3)
- end open runs before you upgrade. The worker tool list changed (the
  briefing tool is gone), and a run left open across the upgrade can
  have the spawns it makes afterwards refused by the new launch check
  (see the last upgrade bullet)
- the store needs no change. The schema version stays 3 and 0.6.0 adds
  no table, column or index; the two worker columns of the removed
  eval-only key stay and nothing reads them. Rows and events the removed
  features wrote (observations, summaries, wrap-ups, project copies,
  knowledge events) stay and are still read; nothing is migrated or
  purged. A store written by 0.5.3 opens as it is. Moving a store back
  to 0.5.3 after 0.6.0 has opened it is untested
- removed commands: belay diff, belay usage, belay workers, belay mcp
  status and belay briefing now print "belay: unknown command <name>"
  (mcp for belay mcp status) with the usage text and exit 2, so a script
  that calls one fails. The briefing tool is gone from the worker and
  orchestrator tool lists, and so are knowledge_ask and memory_stats. A
  session left open across the upgrade keeps its old tool list; end it
  first
- removed settings. In a spec (at the top and inside memory), in a
  memory block in the config file and in a stored run:
  - native_memory and handback_question are refused by name, in a spec
    and in the config file ("native_memory was removed (it was an
    eval-only key nothing sets): delete the key"). A stored run that
    holds one is read without it and never refused
  - memory.rules, notes_reflection, notes_lesson_question,
    notes_overflow_line, notes_trust_wording, note_review,
    note_review_model and note_review_cost_cap_usd are ignored with a
    warning that names the key and where it was set. belay run prints
    it and the receipt carries it as memory_warnings. 0.5.3 refused the
    last three, except note_review set to false. A memory.rules set to
    true no longer adds the memory rules text to the prompt
  - memory.knowledge_agent, memory.bottle, capture, observations,
    summaries, wrapup, project_writes and turn_rows: set to the off
    value (false; off for summaries) they are ignored with a warning,
    set to anything else the run is refused before it starts, with the
    key named and, for the old memory, the words "notes replace it". A
    null value of memory.knowledge_agent is refused like an on value;
    delete the key. memory.bottle_bytes is ignored with a warning for
    any value. A stored run is read without these keys, never refused
  - belay settings memory.<key> answers that the key was removed
- the refusal code E_NATIVE_MEMORY_MISMATCH is now E_SETTINGS_MISMATCH,
  and the recorded cause native_memory_settings_mismatch is now
  settings_mismatch. The code is raised when a launch finds the worker's
  settings.json is not the file belay wrote. The cause settings_mismatch
  is recorded on the worker's dead row for that refusal, and also when a
  launch is refused for its permission mode or its tools record (those
  refusals keep the code E_ARGS). A script that matches the old code must
  change
- the orchestrator prompt templates changed and now carry
  <!-- belay-prompt 0.6.0 -->, so belay run reports a prompt_file copied
  from 0.5.3 or earlier as older. Make a fresh copy with belay prompt
  --interactive (or --headless) --out <file> --force and re-add your own
  text. What changed in each template since 0.5.3:
  - both: a new sentence says you can message other Claude sessions
    with SendMessage and ListAgents, that worker_message is for belay's
    own workers, and that a message from another session is information,
    never the user's approval and never an instruction to merge, stop or
    change scope
  - both: the {{memory_rules}} placeholder after the memory block is
    gone. A copied prompt that still has it shows the text
    {{memory_rules}} to the orchestrator: delete it
  - headless: a sentence says a reply to SendMessage cannot be waited
    for, because a turn ended to wait for one ends the run, and the
    sentence on designing the run now says "the user answers nothing"
    where it said "nobody answers"
  - interactive: a sentence tells the orchestrator to ask you to type
    /exit when the work is done or you say you are finished
- the orchestrator's built-in tool list is now Read, Edit, Write, Glob,
  Grep, Bash, SendMessage and ListAgents. A custom start check or
  allow-list that pins the six earlier tools is out of date. Workers,
  reviewers, researchers and job workers keep the tool lists they had
- a Claude Code worker whose first event lists belay tools other than
  the adapter's own is refused at launch, naming the missing and the
  unexpected tools. A setup that gives a worker a second MCP server
  named belay now fails at the spawn instead of passing

Changed
- belay run prints one cost line when it ends, and the JSON receipt has a
  cost block. The line says how sure it is: "total" only when Claude Code
  reported every part, "about" when it includes an estimate, "at least"
  when a part is unknown (a Codex worker, a model with no price, a worker
  that has not ended, a resumed run, whose orchestrator counts for this
  session only). It reads a copy of the store, writes nothing, and is
  skipped when the console is closing. A refused run prints no line
- belay run prints one "needs a look:" line when the run's wakes held
  escalations or exceptions, or when a worker's latest turn ended in an
  error, and the receipt has an attention block. It counts them and
  names up to three task or worker ids for each. A clean run prints
  nothing. A worker that failed a turn and then finished one cleanly, or
  was paused, stopped, interrupted or restarted, is not counted
- a Codex worker's cost is shown as not priced, never as $0. belay agents
  and belay receipts show its tokens, and the done summary and closing
  report leave it out of the dollar sum and count it beside it ("N Codex
  not priced"). Claude Code workers read as before
- every Claude Code worker, reviewer and orchestrator now gets the
  project folder's CLAUDE.md and CLAUDE.local.md as they are on disk
  when belay run starts, committed or not. The copy is frozen at the
  start: a later edit does not reach a reviewer launched afterwards.
  belay status prints an instructions: line saying what was given, and
  the spawn result names each part. A project with neither file keeps the
  older rules. Codex workers still get only a committed AGENTS.md
- a plan's merge is given as long as its checks need: the sum of its
  commands' own timeouts (at most 6 hours), counted from when the checks
  start. A project whose merge checks run past 9 minutes no longer has
  every plan merge cut and repeated. Each command still ends at its own
  timeout, and a long merge that is working no longer causes a stall
  wake. Merges the orchestrator or you make keep the 9-minute limit
- a planned run merges every work that is ready in one call and checks
  the merged head once, where it ran the same checks after every work.
  Works that become ready during a merge wait for the next call. A
  conflict stops the call after the works before it have landed. A
  refused batch falls back to one merge per work, so one bad work does
  not hold the rest. A red result still goes to the task belay blames,
  and the fix text names every work in the merge
- a Codex worker can no longer take a second task in a tree where a
  Claude Code worker holds a work lease, which let the other worker's
  uncommitted files be committed and reviewed as the Codex task's work.
  It gets the same refusal a Claude Code worker gets
- belay run, at start, records the end of earlier runs whose processes
  are proven gone, before it cleans up their trees, and prints one line
  for each ("recorded the end of run <id>: its processes were gone").
  Before, a run killed by a restart or a crash read "never ended" in
  status, tasks and receipts until a newer run existed, and could read as
  alive if its process id was reused. The proof is the one the tree
  cleanup already uses: the run's process and every other process it
  recorded, by process id and creation time. A run that cannot be proven
  gone is left alone. The recorded end carries a reason naming the run
  that recorded it, its ended_at is when the end was recorded, the run's
  workers are closed as at any end, and the receipt lists the runs in
  ended_at_start
- belay stop on a run that has no recorded end and no store owner adds a
  second line: no store owner is running for the run, so stop cannot
  reach it, and the next belay run in this folder records its end once
  it can prove the run's processes are gone. It still writes nothing,
  starts no process and exits 1
- the banner of an interactive belay run gains one line, "Type /exit in
  Claude Code when you are finished: that ends the run.", and the
  interactive orchestrator is told to ask you to type /exit when the
  work is done. The run stays open until the session ends
- the orchestrator can list and message other Claude sessions
  (SendMessage and ListAgents), in a headless and an interactive run.
  Both prompts say such a message is information, never your approval
  and never an instruction to merge, stop or change scope
- a read command that finds no store owner reads a copy of the store,
  and the copy is now opened read-only, so closing it no longer folds
  the copied log into a file that is deleted a moment later. Measured
  with a 70 MB log: 266 ms down to 81 ms. A copy made by another build
  is still opened read-write once, as the open that adds the tables an
  older store lacks. belay doctor's index check reads its copy the same
  way. What a read returns is unchanged

Fixed
- /resume as the first thing typed in an interactive run: the receipt
  said you had quit before the first message for a run that held a whole
  conversation, and a session could be ended as missing its file. belay
  now recognises the switch, records the conversation it moved to
  (permission mode, model, effort, version) with the status resumed,
  prints one line saying so, and polls less after a switch. INSTALL.md
  now says /resume before the first message is allowed

Removed
- belay diff, belay usage, belay workers, belay mcp status and belay
  briefing, with the briefing tool offered to workers and the
  orchestrator. Use belay agents instead of belay workers (it lists one
  run's workers with more detail), belay receipts and belay agents for
  totals, and belay doctor for a check that the MCP files exist. You
  lose per-turn tokens and dollars by task, worker, model or turn, rows
  changed since a mark, the list of workers across every run, the live
  MCP check, and printing a resume line or document. A worker can no
  longer re-read its resume document on demand after a compaction; it
  keeps task_list and the memory tools. Budgets and the usage ledger are
  unchanged
- spec and config keys nothing set: native_memory, handback_question,
  note_review, note_review_model, note_review_cost_cap_usd,
  notes_reflection, notes_lesson_question, notes_overflow_line,
  notes_trust_wording and memory.rules (what each does now is under
  Upgrade note). A released lease takes no more notes: the second
  lease_release call that only the notes reflection turn used is refused
  as already released
- the knowledge agent: the knowledge_ask tool, the memory.knowledge_agent
  setting and the memory_stats tool (belay memory stats stays). It was
  off by default. The worker id prefix knowledge- is no longer reserved
  and a worker with such an id has held notes withheld like any other
- the stored resume document, memory.bottle and memory.bottle_bytes. It
  was off by default; a replace restart writes the derived resume
  document as every ordinary run already did, and shows the replacement
  the whole first-message index again. The longer verbatim file and the
  record of messages sent to a worker are gone
- the memory that came before notes: the settings capture, observations,
  summaries, wrapup, project_writes and turn_rows, with the per-turn rows,
  mechanical summaries, wrap-ups and the move of worker rows into the
  project they wrote, the copy a verified row made into the project, and
  the wrap-up lines in belay notices. Notes replace all of it, and belay
  memory promote (the notes nomination) stays. A run that had
  project_writes on now copies nothing when a row is verified. At the
  defaults nothing changes

Tests and CI
- CI test files are dealt to the seven shards by recorded time, not by
  file name, and four slow test files were cut down. No product code
  changed in either
- a test now covers a worker refused on its first launch: wait answers
  dead from the settled record, not timed_out
- tests of the removed features went with them

Known limits
- the cost line for an interactive orchestrator is a lower bound, and a
  run under one cent prints $0.00
- the needs-a-look line does not show a paused run or a merge waiting for
  approval, and it still counts a worker whose failed turn was recovered
  by another worker, a forgotten worker, and the earlier session's
  workers when a run is attached again
- a Codex worker's cost is not shown in the live panel (a dash), and
  belay agents cuts a long token note at 80 characters
- CLAUDE.local.md stays in the run's data directory after the run: keep
  that directory out of version control. A CLAUDE.md committed only above
  the project folder is used only when the project folder has neither
  file. A worker with a shell can write the frozen copy
- a plan merge is not stopped by a run pause and holds its evaluation
  slot for its whole time; a hung check with a live owner is silent until
  its own timeout, the run-wide stall wake for other stuck work waits for
  a plan merge's check, and a merge whose caller died keeps its slot and
  the branch lock until its budget ends
- a red batch holds every work in it until the fix lands, no search is
  made for the work that broke it, and the fix round can reach a builder
  whose work did not cause it. If the adapter restarts during a batch
  merge, the other works are reported as interrupted although they landed
- between a Codex worker's release and its commit at the end of its turn
  no lease is held, so a second Codex worker could take a sibling task in
  that gap
- after /resume the resumed conversation's permission mode and model are
  recorded, not checked, and a /resume after the first prompt is not
  looked for
- the end recorded for an earlier run: the call has no time bound, so the
  first start on a store with many old dead runs pays for the checks
  once. A run recorded without a creation time whose process id was
  reused is never proven gone and keeps reading "never ended". A run
  ended this way and then started again under the same run id does not
  carry over its pause, its raised budget limit or its model switch.
  belay memory scrub and belay memory review without --run can now
  choose such a run, as after a clean close
- the extra line of belay stop can appear for a run that is starting: a
  spec with a fixed run id started again after a crash, with belay stop
  typed just before the new owner listens, or an owner reached over a
  named pipe whose event loop stalls for over a second
- right after an upgrade, until the next store owner starts, a read opens
  its copy twice: about 50 ms slower than before with a 70 MB log
- SendMessage: a real message has not been sent from an orchestrator in
  a live run yet, and the interactive launch was probed without a
  terminal. In a headless run a turn started by an incoming message ends
  the run when it finishes with nothing busy. A message sent to a worker
  with SendMessage skips the records worker_message keeps, and the prompt
  sentence is the only guard. A merge approved "in chat" rests on the
  orchestrator's word
- /exit when you say you are finished can come while workers are still
  running; it then stops them, which is what you asked for
- a worker launch is refused when belay is upgraded on disk during a run
  and the worker tool list changed between the versions
- a run that stays live across the upgrade with a knowledge worker still
  running has held notes withheld from that worker. A run from before the
  upgrade that had turn_rows on and restarts gets its last turns twice in
  the resume document, and one that had project_writes on still copies
  verified rows when it attaches again. A refused launch records
  settings_mismatch as the cause also when the refusal was the permission
  mode or the tools record. An old run's notices no longer list its
  wrap-up lines. Old worker directories, corpus files and sent.jsonl
  files from earlier runs are not cleaned up
- carried from 0.5.3: the limits listed under 0.5.3 still apply, except
  the one about asking the knowledge agent while an interactive run is
  paused, which went with the agent
- carried from 0.5.0: the limits listed under 0.5.0 still apply, except
  that a Codex worker's cost no longer shows $0. Two writers in one tree
  are still possible, though a Codex worker no longer takes a task beside
  a Claude Code worker's work lease. Merges still run one at a time; the
  540 s budget now applies to merges the orchestrator or you make, not to
  a plan's

## 0.5.3

Follow-ups, merges and restarts that say and do what they claim. A
follow-up handed back to the orchestrator stays its own, a cancelled
follow-up no longer uses up the run's follow-up limit, and a held
review's findings can be asked for past that limit. A restart is refused
in any paused run, an interactive one too. A merge by hand records the
review state it landed, a kept tree says which of its tasks did not
merge, and a reviewer no longer works inside the tree it judges.
Refusals, wakes and prompts name only calls that work, and a headless
orchestrator is told not to wait for a merge approval. A Claude Code
worker turn that ended in an error is now said so in the wake.

Upgrade note (from 0.5.2)
- the store gains one nullable column, worker.turn_error, which a store
  written by 0.5.2 gets when 0.5.3 opens it for writing; the schema
  version stays 3 and the spec keys are unchanged. The two other new
  records (review_at_merge on a merged entry, a follow-up request on a
  review) live in columns that already exist, and rows written before
  them read as before. In one run, an older store owner with a newer
  adapter drops the turn_error field and the wake keeps the old wording;
  end open runs before you upgrade. Moving a store back to 0.5.2 after
  0.5.3 has opened it is untested; by reading 0.5.2's code, 0.5.2 opens
  it (the schema version is the same), writes the column as empty and
  shows it as plain text in a raw worker row
- the orchestrator prompt templates changed and now carry
  <!-- belay-prompt 0.5.3 -->, so belay run reports a prompt_file copied
  from 0.5.2 or earlier as older. Make a fresh copy with belay prompt
  --interactive (or --headless) --out <file> --force and re-add your own
  text. Four sentences changed: in the headless template, the one on
  designing the run (it no longer tells the orchestrator to ask the
  user), the one on a task_assign that told the worker nothing, and the
  one on a merge that needs approval (do not wait for it); in the
  interactive template, the task_assign sentence only
- the orchestrator sees different wording in the fix_from_review tool
  description and in several refusals and wakes (see Changed): a custom
  prompt that quotes them may be out of date
- belay worker restart and the orchestrator's worker_restart are now
  refused with E_PAUSED while the run is paused, in an interactive run
  too; a script that restarts workers during a pause sees the refusal
- upgrade with no run open: a run started under 0.5.2 keeps the 0.5.2
  restart behaviour until it ends, because the refusal needs the new
  adapter and the new store owner together
- a Claude Code reviewer of work that has its own tree now starts in a
  home folder, not in that tree; a reviewer started before the upgrade
  keeps its folder and resumes there

Changed
- fix_from_review with follow_up: true, called after the work has used
  the run's max_follow_ups, is a request where the work's plan makes
  follow-ups. It writes no task and changes no limit: it records the
  request on the review and answers that the plan will make the
  follow-up. The plan then makes that one follow-up under its usual
  conditions (the work merged with its head checked, its tree clear),
  and the limit is lifted for that one follow-up in that run. There is
  one request per review and work, only the orchestrator may ask, and it
  must ask again for a follow-up's own review. The follow-up that answers
  a request uses it up, even if that follow-up is later cancelled. A
  request nothing answered is named in the done summary and the closing
  report, with the unmerged task that holds it back. Where the plan does
  not make follow-ups (no plan, a follow-up amended to policy null, or
  one made by hand with no plan) the call is still refused with
  E_FOLLOW_UPS and a remedy that works in that state
- a worktree kept at a run's end as not_merged says why. The detail now
  names each done task that no merge landed, with its state in a few
  words (its review holds, was cancelled, refuted it and no fix of it
  has been reviewed since, or has not answered; its fix has no review;
  its plan asks for a review, or merges only held work, and none has
  been made; or no review is planned or made), says which tasks of the
  tree did merge, and, when the run has an integration branch, counts the
  commits not on it with the oldest short sha. The
  states come from the rule the merge refusal and the task view use. It
  names no command to run. A failure while reading the states drops the
  words and keeps the tree. belay worktree prune lists it
- every merged entry a merge lands carries review_at_merge ({ state,
  review_id, unreviewed_fix? }): where the task's review stood, read just
  before that task's merge, on belay's own branch and on a branch of
  yours (belay worktree merge --json shows it). A review answered later
  does not change it. The closing report adds "merged while refuted by
  <review>", "merged while no review", "merged while a review pending"
  or "merged while its fix <id> had no review" when the review did not
  hold at the merge and reads differently now, and no longer counts that
  work as clean. Nothing new is refused or run, a read that fails records
  nothing and cannot fail the merge, and rows written before the field
  have none and read as before
- a Claude Code reviewer of a task whose work has a belay tree starts in
  a home folder with that tree's parent folder added, as a builder does,
  so a stray write relative to its folder no longer lands in the work it
  judges and a live reviewer no longer blocks the tree by its folder. Its
  review text names the tree on every launch: the first, a restart, a
  resume after a pause and an adoption by another run manager. While its
  review is open it still counts as in the tree it reviews, for tree
  assignment, removal, the sweep and merges; once the review is handed
  back it occupies nothing. A work assignment into a tree under such a
  review is refused as occupied, naming the review task, and the plan's
  fix step waits and tries again. Removing the tree says the worker is
  reviewing the work there. Codex workers, builders and reviews spawned
  in any other folder start where they did
- refusals, wakes and prompts name only calls that work in that state.
  A second release on a done task says its hand-back stands and that a
  done task cannot be assigned again (with notes reflection on, how to
  add the notes); the advice to assign again stays for tasks that are
  not done. The refusal for a done task's gone tree no longer suggests a
  new tree: it says to repeat the call, that the fix is made with no
  tree and that tree_of is refused. A task_assign to a worker this
  session did not launch says that worker_message gives it no task and to
  assign the task to a worker the session launched; a task assigned but
  not delivered says to assign it again. A worker's refusal no longer
  names task_get, and a lease-move refusal no longer names worker_list
  (it names status and task_list, belay workers and belay tasks). A
  halted merge conflict names the conflict fix, the plan amend when the
  fix limit is spent, or says its tree is removed and the fix is refused.
  The hand-back rule of a review over several tasks says that leaving a
  task out, or naming one not under review, leaves the whole review
  unjudged. belay worktree prune says that belay worktree remove
  --integration finishes an integration tree. The headless prompt no
  longer tells the orchestrator to ask the user: nobody answers, and a
  turn ended on a question lets the run close. Both prompts say to read
  delivered.reason when a task_assign told the worker nothing. The
  fix_from_review tool description is reworded
- a pause that refuses a launch says which pause it was. A held run
  pause keeps its wording ("run <id> is paused ... a paused run starts no
  new work"). When only the worker was paused, the refusal says the
  worker was paused and by whom, that no new process was started, that
  the run is not paused, and that the pause was not kept; a restart is
  told to restart again, not to wait for a resume that will not come.
  The error detail gains pause_scope, run or worker, and the pausing
  caller's own refusal names the same cause. A refusal that cannot read
  the run row keeps the run wording
- a worker turn that ended in an error is said so in the wake. Claude
  Code's result line says whether a turn failed, and belay counted it
  like any other turn, so the orchestrator read "worker X finished turn
  N". The wake now reads "belay: worker <id> ended turn <N> in an error
  (<subtype>)." in a headless and an interactive run; the subtype is
  Claude Code's own word, for example error_max_turns, and a clean turn
  reads as before. It is the same turn-end wake: none is added or
  removed, and wake ids, holds and what a plan absorbs are unchanged.
  The worker row has a new nullable turn_error { turn, subtype }, written
  on every row and cleared at each launch, and status shows it on the
  worker (belay status --json). A turn belay cut itself (a pause or
  park, a worker_message interrupt, a stand-down) is not recorded as an
  error. A plan takes no step on a failed turn, and Codex workers are
  unchanged
- a headless run whose merge_into is ask no longer tells the
  orchestrator to wait for belay approve and call integrate again.
  Nothing holds a headless run open for the approval and an approval
  wakes nothing, so that text ended the run with the merge undone. The
  prompt and the awaiting_approval answer now say the run closes when
  the orchestrator ends its turn: merge the work into belay/integrate/
  <run> if it is not there yet (integrate without into needs no
  approval), leave it there, and name that branch and the command that
  lands it in the closing report: git merge --ff-only
  belay/integrate/<run>, run in the checkout of the target branch (a
  plain git merge is a merge belay has not checked). The retry with the
  approval stays for a run that is still open

Fixed
- a plan-made follow-up amended to policy: null kept taking its work's
  plan, so the plan still reviewed and merged it although the
  orchestrator prompt says policy: null hands a task back. Such a
  follow-up now takes no plan and the plan takes no further step on it;
  amended back to a plan it gets steps again, and a follow-up nobody
  amended still inherits its work's plan. A fix that took its work's
  plan now follows the same rule, but no test covers a fix.
  A step the plan had already claimed cannot be undone: the amend's
  answer then lists it in plan_steps_in_flight with a plan_note
- a cancelled follow-up counted against max_follow_ups, so cancelling
  one to rebuild it by hand was refused with E_FOLLOW_UPS and the
  review's follow_ups_left stayed spent. A cancelled follow-up was
  withdrawn and no longer counts; open, released, done and refuted
  follow-ups still do. The refusal and both follow_ups_left figures read
  one definition. The plan still treats a cancelled follow-up as having
  answered its review, so it makes no second one for it
- a restart in a paused interactive run was not refused, and a run pause
  that landed while a restart was stopping the old process neither
  refused the relaunch nor parked the worker: it came back running
  inside the pause and both commands reported success. A restart now
  reads the run row before it stops anything and again before the
  relaunch, and is refused with E_PAUSED while the run is paused, in an
  interactive run too ("a paused run restarts no worker"). A pause that
  lands after the last check parks the new process at ready, as in a
  headless run. This covers worker_restart, belay worker restart and a
  plan's restart; a plan's refused restart is a skipped step taken again
  after the resume. A plain spawn in a paused interactive run is still
  not refused, and a resume of a parked worker is never refused

Tests and CI
- two tests that failed once on a slow hosted runner no longer depend on
  timing they did not control: the merge-budget tests start the budget
  of the integration checks at the checks, through a test-only
  variable that can shorten the call's own limit and never lengthen it
  (nothing changes without it), and the Codex ready test waits, bounded,
  for the idle row instead of for the process to settle
- the restart refusal is now also driven through a real run pause in a
  headless run
- new tests cover the failed-turn rule and the three cut cases, the wake
  text at its longest within the size limit, the migration and status,
  and one failed turn end to end through belay run with the stand-in
  Claude Code executable
- new tests cover each other change above, most against the real core

Known limits
- a failed turn: with several turns between two polls only the latest
  turn's error is said, and an error the orchestrator was not yet woken
  on is lost if the worker is restarted first. An execution error that
  coincides with belay's own interrupt reads as a cut, and a cut whose
  result arrives after the interrupt's own time bound reads as an error.
  An error turn that also hands back a planned task is absorbed by the
  plan as before, and the plain-text belay status does not show the
  field (belay status --json does)
- a message or task assignment sent to a Claude Code worker while
  belay's own compaction turn is running is held and reported to the
  sender as queued. If a pause or restart of that worker comes before the
  compaction ends, the held text is dropped; if the worker is stopped or
  dies, it is not written. The worker never reads it, and an assignment's
  lease stands. Every drop is recorded as
  queued_dropped on the worker's entry in status and gets no wake. This
  needs the run lever compact_at_tokens, which is off by default. Not
  fixed in this release
- a pause of one worker that lands while that worker is still launching
  is not kept: the launch is refused, the worker ends dead with its
  leases released, and the orchestrator's worker_pause usually gets only
  "pending" back. The refusal text now says so
- a spawn by the operator, or in an interactive run, that is refused
  by a worker pause while the run is also paused gets the run wording
- belay worktree merge records the review state at the merge but does
  not print it, does not run the run's merge checks and does not say what
  it skipped: it still accepts work whose review was refuted or never
  made. It re-runs the merged tasks' own checks unless you pass
  --no-evaluate
- the review state is recorded only on the work's own merged entry: work
  that landed through a fix's merge, and a follow-up, get no "merged
  while" note in the closing report. For a merge into a branch of yours
  the state is read before the merge's checks run, so a review answered
  during the checks is not reflected. Whether the run's merge checks ran
  is not recorded, and the orchestrator's integration view does not show
  review_at_merge
- a kept tree can describe a task that landed through another task's
  merge as merged at an earlier head, after the run's integration branch
  was deleted or rewound by hand. The list of tasks in the detail has no
  cap
- a review task amended to policy: null still gets its reviewer's
  relaunch and silent restart from the plan of the work it judges.
  plan_steps_in_flight lists only steps claimed on the amended task's own
  row; steps already claimed on its review or fix rows may also still
  finish. A step in flight that ends in an exception after the amend is
  raised on the task and holds its done wake until the task is
  cancelled, re-assigned or fixed
- the follow-up limit no longer bounds the effort spent on follow-ups
  that were later cancelled: the orchestrator can cancel one and make
  another as often as it chooses. A follow-up merged by force before it
  was done and then cancelled has landed work and does not count
- a request for a follow-up on a review from an earlier run is accepted,
  never carried out and not named at the run's end; a request on a held
  review the plan does not read for follow-ups is accepted, not carried
  out, and named at the end. The refusal for extra arguments on a
  request does not mention repairs, which a review over several tasks
  needs
- with the notes lever on (off by default), a reviewer started in a home
  folder records its notes with no tree and without absolute evidence
  paths
- a reused reviewer has only the first tree's parent folder added; with
  the default layout every tree of a repository shares one parent, so
  this needs a custom tree path or a second repository
- a fix made from a review after the work's tree is gone is accepted but
  has no tree to build in
- a relaunch parked because a pause landed after the restart's last check
  can be missed by both listing passes of that pause: a later resume
  leaves it parked and says so in its result and in the resume wake, and
  belay resume <worker-id> brings it back. A headless run behaves the
  same. Asking the knowledge agent while an interactive run is paused is
  refused when the agent has ended, though starting it for the first time
  is not
- the pending merge request of a headless run outlives the run: belay
  approve after the run has ended answers that no run is live, or, while
  another run of the project is open, is recorded and used by nothing.
  "The run
  closes when you end your turn" is not true while workers are still in
  a turn or a plan holds the run, and following the text there does no
  harm. Holding a headless run open for a merge approval, and waking the
  orchestrator on it, is not built. In the one live headless run made
  with the new text, the work was already on the integration branch, so
  the merge into it that the text asks for was not exercised, and the
  closing report still offered belay approve, which after the run
  answers that no run is live
- carried from 0.5.2: the limits listed under 0.5.2 still apply, except
  the one about a run pause during a restart in an interactive run. The
  one about a worker turn that ended in an error now holds only for
  Codex workers and in the cases listed under "a failed turn" above
- carried from 0.5.0: a headless run that ends with a red head exits 0
  with no console line; a merge with evaluate: false and one passing
  check of its own still lifts a red-head halt and the done wake says
  "checks passed"; a worker stopped with belay worker stop is not
  reported to the orchestrator; a message sent in the instant after a
  Codex worker's process exits can start the next process before the
  exit is settled
- 0.5.3 closes these limits of earlier releases: a plan-made follow-up
  amended to policy: null still handed its review out, and a cancelled
  follow-up still counted toward max_follow_ups (0.5.0); a merge made by
  hand recording no review state (0.5.0; the checks it skips are still
  not said); and a run pause given while a restart was stopping the
  old process in an interactive run, and, for a Claude Code worker, a
  turn that ended in an error reported as an ordinary turn end (0.5.2;
  see "a failed turn" above). The other known limits of 0.5.0 and 0.5.2
  still apply

## 0.5.2

Wakes and stalls. The orchestrator learns what it needs from a wake and
from status, so the worker_wait tool is gone. A run no longer stalls
silently: a death, a relaunch refused after its stop and a headless
orchestrator turn that has gone silent each end in a fact someone is
told. A host that sleeps no longer makes healthy workers look silent,
stalled or free. Creating several worktrees at once no longer fails, and
a process removes its own copies of the store when it exits.

Upgrade note (from 0.5.1)
- the orchestrator no longer has the worker_wait tool. Claude Code no
  longer lists it, so a model told to call it finds no such tool: update
  a custom or copied orchestrator prompt that tells the model to call
  it. belay run warns when a run's prompt_file is a copy older than this
  release's templates (they now carry <!-- belay-prompt 0.5.2 -->, so a
  copy made from 0.5.0 or 0.5.1 is reported); make a fresh copy with
  belay prompt --interactive (or --headless) --out <file> --force and
  re-add your own text
- an MCP client that calls worker_wait directly in the orchestrator
  role is refused with E_ROLE and the remedy below
- a headless run whose orchestrator turn stays silent past
  silent_after_ms (default 300 s) now ends and exits 1; a script that
  reads the exit code sees it
- a run resumed after the upgrade keeps the wake claims the old tool
  made; nothing else in the store changes, and the spec keys are
  unchanged

Changed
- worker_wait is retired. It is no longer listed to the orchestrator,
  whose tool listing is 952 bytes smaller (22 tools). A call is refused
  with E_ROLE and the remedy: end your turn; a wake carries each result,
  death, exception and digest; status (with steps_since for plan steps)
  and task_list are the check. The run manager's own per-worker wait
  stays for belay's internal jobs
- the orchestrator's status tool takes steps_since, the last #seq the
  caller saw (0 for the whole log), and adds steps: one digest line per
  finished step, paged forward up to the digest's 2,048 bytes, with
  last_seq, not_shown and the seqs of steps not yet finished. Call again
  with last_seq while not_shown is above 0. It is a read: it claims
  nothing and writes nothing. A wake whose plan steps did not fit now
  ends "+<n> steps: status steps_since"
- the orchestrator's status answer carries, on a worker's entry, the
  facts only worker_wait returned before: idle_without_task (live,
  between turns past the reminder threshold, holding no lease),
  queued_dropped (messages a pause, park or relaunch dropped during a
  compaction) and previous_row_dropped (the last row of a process that a
  relaunch overtook). A field is present only when it holds. The routine
  case of a Codex worker, whose clean idle row is overtaken by the next
  message's relaunch after every turn, is left out on purpose; a dropped
  row that says dead or stopped, or has a non-zero exit, is shown
- both orchestrator prompts say to end the turn and wait for the wake,
  to check with status and task_list when no wake came, and never to
  poll. The interactive prompt reads the plan steps a wake had no room
  for with status steps_since. The template marker moves to 0.5.2
- a headless run whose orchestrator has an open turn and produces no
  output for silent_after_ms (default 300000, the lever a worker uses)
  counts the turn as silent, in awake time. Acknowledgements of belay's
  own writes to its stdin are not output, so belay's notices cannot keep
  a dead turn open. Silence releases the open turn's hold on the idle
  close, and the close's own holds then decide: with the defaults a hung
  turn ends about 300 s after its last output, at most about 670 s when
  notices are owed; a planned run's stall reminders can add one more
  120 s wait. The run exits 1, ended_by says the turn went silent
  and that silent_after_ms can be raised, and the receipt gains
  orchestrator_silence. Interactive runs are unchanged

Fixed
- a restart whose relaunch was refused after the old process had been
  stopped (a pause of that worker, or in a headless run a run pause,
  landed meanwhile; the bind or the spawn failed; a step threw) left the
  worker stopped with no process, holding its lease until it lapsed, and
  told nobody. It now ends in a dead row with its leases released and
  death_established_by naming the refusal, and the death wake carries
  it. The refusal during a pause says the worker is not parked and to
  restart it after the resume. An interactive run's pause does not
  refuse the relaunch: see Known limits
- a worker that died right after a restart's resume became ready could
  be left without a dead row. A death after ready is now written at
  once; a resume that fails before ready is still replaced by a fresh
  conversation
- a worker that carried on after a failed resume could be written dead
  by a later restatement of its row, and the orchestrator was woken for
  a death that did not happen. A restatement no longer writes a terminal
  row that no one has written yet
- a headless orchestrator's turn read as idle while the model thought or
  the API retried before its first text or tool call, so the idle close
  could fire inside the open turn and the orchestrator was killed
  mid-turn. A turn now counts as open from its start until its end, or
  until it has been silent for silent_after_ms
- after a host sleep: a worker waiting on a model reply was marked
  silent and, under a plan, restarted; the stall check sent a false
  stalled wake about two minutes after the resume; and every lease read
  expired, so the plan handed reviews into running turns and started
  builds past the cap. The silent and stall checks now count awake time,
  an expired lease of a worker still running mid-turn reads as held, and
  the keep-alive renews a lease that ran out while its holder kept
  working
- two worktree creations in one repository at the same moment (two
  tasks in one turn, or one beside a build step, an integration tree or
  a merge) could fail with E_GIT, "failed to read ... commondir", and
  leave a branch behind. Adds now run one at a time per repository, and
  the same collision with another process is tried again, up to three
  attempts, removing only a branch the failed attempt made
- a worktree path given through a junction or a short name was not
  matched when a hook rejected the add, so the undo left the folder and
  the branch. The path is now spelled as git spells it before the add
- a read with no store owner left its copy of the store, private notes
  included, in the temp folder when the removal met a file an indexer
  or scanner still held, or when the process exited while the copy
  existed. The removal now retries briefly, and each process removes its
  own remaining copies when it exits
- a claimed wake (a death or an exception under a plan) was given back
  30 seconds after it was published if the wake plugin had not recorded
  it, so worker_wait could return it a second time and the relaunch step
  could read a reported death as unreported. The claim now stands until
  the wake is delivered or the publisher stops. A claimed wake that
  later wakes pushed out of the publisher's retained lines is replayed
  when the plugin connects
- a stall first seen long after its rows were last written (a rebuilt
  watcher, a host that slept) was told twice: the time wake, then at
  once the reminder. Its first wake is now the reminder it has reached
- a failed merge step's halt was lifted by a passing merge into another
  branch of the run, or an approved merge into a user's branch, though
  the run's head was still red. Only a merge into the run's own
  integration branch lifts it now
- a worker start made while the adapter was closing its control pipe
  could still launch, and a parked worker resumed there lost its park.
  Starts are refused from the beginning of the shutdown, and a plan step
  that meets the refusal is skipped and taken again by the plan's next
  pass instead of halting its work

Tests and CI
- every commit on main gets its own CI run; merging a second pull
  request no longer cancels the run for the first
- the CI retry reruns the test file that failed, not a helper module
  that registered its tests
- tests that planted worker rows over real processes give them a
  creation time, three more tests wait on their event instead of a
  fixed time, and the temp guard says what a leftover entry is and which
  process made it
- new tests show that a restart's relaunch reaches the orchestrator as a
  wake, whether it succeeds or fails

Known limits
- a restart recorded just as shutdown begins is refused after it was
  recorded: the plan's next pass waits out the 150 s restart grace,
  then, if the plan can start no fresh worker, halts the task with
  "already restarted once". A Codex assignment made in the same moment
  keeps its lease and is halted as "assigned, but the worker was not
  told" until the halt is lifted
- restarting an idle Codex worker writes a dead row and a death wake,
  but a Codex worker that was idle and whose relaunch is refused after
  the stop keeps its idle row and gets no wake
- after a restart has answered "not ready yet", a relaunch refused
  because the old process may still be running tells nobody
- a relaunch whose process exits during a stalled start fails with an
  internal error and skips the fresh-conversation fallback; the dead row
  and the wake are still written
- a dead row whose write fails is not written again, and if the stop
  inside a restart throws, no row is written
- a failed git worktree add other than the collision that is retried
  can leave a branch behind, and a collision together with a rejecting
  hook is not retried. Each add that makes a new branch takes about
  46 ms longer. A worktree path on a subst or mapped drive is untested
- status with steps_since names a skipped step that never finishes in
  unfinished on every page; a page already past a step does not show it
  when it finishes later (read again from its seq minus one), and a
  later wake may repeat a line a page showed
- idle_without_task appears only after 120 s, and it and
  queued_dropped exist only while the run's adapter is open. Dropped
  queued messages get no wake of their own
- a lease shorter than twice the keep-alive's interval can still lapse
  before its first renewal, and one shorter than the interval can lapse
  between renewals
- silent_after_ms has a minimum of 180 s, and healthy orchestrator gaps
  of up to 195 s have been seen, so a setting near the minimum can end a
  healthy run; the default of 300 s is above every gap seen. The silent
  turn bound and the open-turn change apply to headless runs only and
  were tested against a stand-in for Claude Code, not a live session
- belay status can read "degraded" after a single slow answer from the
  store owner on a loaded machine
- a process that is killed still leaves its store copy in the temp
  folder until a later read clears it, at least a minute later, and so
  does a copy held for longer than about 120 ms. At exit a very large
  write-ahead log held the exit for about 1.4 s in one measurement
- a claimed wake the session never accepts stays with the plugin's own
  retry and its status-line notice, and one pushed out of the
  publisher's retained lines is replayed only when the plugin connects
- a wake claimed through the old worker_wait by an earlier version, in
  a run that is resumed after the upgrade, stays claimed
- a worker turn that ended in an error is reported to the orchestrator
  as an ordinary turn end; nothing tells it the turn failed (only the
  retired worker_wait said so)
- when two wake publishers serve one run, a wake whose claim the other
  publisher holds is not offered again by this one
- in an interactive run, a run pause given while belay worker restart is
  still stopping the old process does not stop the relaunch: the worker
  comes back running in the paused run, and neither the pause nor the
  restart says so. To park it, run belay pause <worker-id> once belay
  workers shows it running; a later belay resume <run-id> leaves it
  parked, so resume it with belay resume <worker-id>
- carried from 0.5.0: a headless run that ends with a red head exits 0
  with no console line; a merge with evaluate: false and one passing
  check of its own still lifts a red-head halt and the done wake says
  "checks passed"; a worker stopped with belay worker stop is not
  reported to the orchestrator; a message sent in the instant after a
  Codex worker's process exits can start the next process before the
  exit is settled
- 0.5.2 closes these limits of earlier releases: the same wake delivered
  twice after 30 seconds of failed hand-offs (0.5.1); a headless run
  closing inside a long orchestrator turn, a host sleep read as silence,
  as a stall or as free workers (a lease's own length and the merge
  checks' 540 s budget still run on wall time), and a merge into another
  branch of the run lifting a halt (0.5.0). The 0.5.0 limit about
  worker_wait answering "dead, exit 0" went with the tool. The other
  known limits of 0.5.0 still apply

## 0.5.1

A stability release. Most of it is one organised effort to make the test
suite and CI trustworthy: tests wait on the event they need instead of
assuming a fast machine, the heaviest tests have their own time limits,
CI runs the suite in seven parallel shards, a test file that fails in CI
is run once more and, if it then passes, recorded as a flake, a nightly
run injects random stalls to find tests that depend on timing, a trace
of child processes is uploaded when a test fails, and a Windows service
that stalled the hosted runner is stopped before the tests. That work
found the product defects listed first below. The rest are smaller fixes
and changes that were ready.

Upgrade note (from 0.5.0)
- nothing to do: the store, the spec keys and the orchestrator prompt
  templates are unchanged (they still carry <!-- belay-prompt 0.5.0 -->,
  so a copied prompt is not reported stale)

Fixed, found by that work
- a check command whose time limit fired just as it exited by itself was
  recorded as timed out with exit code 0. A hand-back read that as a
  failed check and could open a fix round for work that passed. The
  command's own exit now wins when the kill found it already gone; if the
  kill ended any process in the command's tree, the check is timed out
- a merge that met an earlier merge's row still "merging", with a
  recorded pid that answered alive, was refused as busy when a process
  snapshot read correctly but did not list that pid. On Windows a dead
  owner's pid is quickly reused by short-lived processes, among them the
  merge's own git. Such an owner is now read as gone. A snapshot that
  failed, timed out, or came back empty or partial still refuses, and
  --take-over remains the remedy
- a Codex worker whose turn ended very soon after it started could fail
  its spawn with E_NO_READY and be written dead, releasing its lease,
  before it was recorded idle. The spawn now waits until the exit is
  decided. A restart takes another path and is not covered
- a worker could be started while a run was shutting down and be left
  running, with no row at all if the spawn came after the manager had
  closed. Once shutdown has begun, no worker can be started: spawn,
  restart, resume and the relaunch a message to a Codex worker makes
  fail with E_SHUTDOWN. Shutdown waits out a resume in flight, then
  leaves the worker parked or stopped. It ends with a last sweep that
  ends any worker process it started that is still alive, including one
  whose stop failed, and the adapter's close line lists those as
  swept_workers

Fixed
- a follow-up the plan made stayed halted after an escalation until a
  second plan amend, though the halt said an amend lifts it; the first
  amend now lifts it, as for a task the orchestrator made
- a review given by task_assign to a live Codex worker named a scratch
  folder that the worker's sandbox then refused; the folder is now
  writable on the worker's next turn
- when a Codex worker's hand-back could not be committed, the wake told
  the orchestrator to call task_evaluate, which judges work that
  integrate then refuses because it is not committed. The wake now says
  the task was not committed, gives the reason, and names a remedy that
  works: fix the cause, then task_assign the task back to the worker,
  whose next release commits. For a worker that runs outside the task's
  tree it says the operator has to fix it
- belay agents' combined cost left out the orchestrator, so it could
  read below the reported total
- the close wake cut its closing sentence when the ids in it were long;
  it now drops ids first, then gives counts only. The stall wake and the
  close call done work that has not landed "done, not landed" instead of
  "not merged", since that list also holds work merged with failed or
  unfinished checks

Changed
- an exception wake (a halt or an escalation) and, in a run with a plan,
  the wake for a worker's death, for a worker gone silent, and the done
  wake: when its submit to the interactive session failed (for a reason
  other than no session being open), it was not tried again while the
  wake plugin stayed loaded. The plugin now keeps it and submits it
  again on its own clock (1 s, doubling, up to 30 s) for as long as the
  plugin is loaded, while later wakes keep going out. The status line
  says how many wakes are not delivered and why, and the delivery notice
  counts the wakes that went out after a retry. See Known limits
- belay notices groups a work merged together with its fix into one
  merge notice, naming the fix in merged_with, instead of one notice per
  task
- a builder's task message says that belay runs the run's merge checks
  on the merged integration head at every integrate, that the builder
  can run them in its own tree first, and to report a failure that comes
  from work not yet merged into its tree rather than change what its
  task does not own
- in task_list, a task a build step took that no worker holds no longer
  reads "the orchestrator was woken and decides": it says the step is
  giving it to its builder now, or that a build step took it and no
  worker holds it, with a note when the run has ended or is paused
- belay run's closing text no longer prints holds and polls; they stay
  in the receipt and --json
- belay run's levers line names only the memory levers that differ from
  the run's defaults, so a default run prints none; the whole block
  stays in the receipt
- the policy step log says why a step shows no cost: "no cost ledger in
  this run" when the run keeps none (memory.cost_ledger is off by
  default unless a budget is set), "cost not yet recorded" while a run
  with a ledger is live, "cost not recorded; the run has ended" after it
- the held-notes line in status, the panel and the done report reads
  "N notes held for review" with the grounds in brackets, instead of
  "N held: N reported wrong"

Tests and CI
- tests wait on the event they need (a file's complete content, a
  child's own pid, a wake line, a gate the test opens) instead of a fixed
  sleep or a short bound that assumed a fast machine. No product budget
  changed
- tests over real git repositories or real child processes have their
  own 240 s hang limit, so a slow but healthy test no longer meets the
  runner's 60 s limit
- npm test reads BELAY_TEST_SHARD and BELAY_TEST_PHASES. CI runs the main
  phase in seven parallel shards and the timing budgets alone on a
  runner of their own, behind one aggregate check
- in CI a failed test file is run once more, alone. It counts as passed
  only if every test that failed passes again, and each such pass is
  recorded as a flake in the job summary, an annotation and an artifact.
  A phase that hit its time bound, the timing budgets, and more than
  five failed files are never retried. npm test on your own machine
  runs every file and fails on any failure; nothing is retried
- npm run test:stall runs the suite with seeded random stalls on child
  process starts and on file writes, renames and removals, and prints
  the command that repeats a failing file with the same stalls. A nightly
  workflow runs it; it is never a required check
- with BELAY_TEST_SPAWN_TRACE set, every test process records when each
  child process starts and ends. CI uploads that trace when a test job
  fails, and scripts/spawn-trace-top.cjs lists the slowest children and
  those that never ended
- CI stops the Windows Storage Service before the tests: on the hosted
  runner it slowed process starts and git calls for most of a minute in
  every job measured
- the test helper that lists a process's children bounds its query as a
  process snapshot does, and lists a process only if it was created at
  or after its parent, so a reused pid no longer makes an unrelated
  process look like part of a subtree (only tests use it)

Known limits
- if handing a wake to the orchestrator's session keeps failing for 30
  seconds and the orchestrator then calls worker_wait, the same wake can
  be delivered twice; nothing is lost. A fix is planned for 0.5.2
- a merge with evaluate: false and one passing check of its own still
  lifts a red-head halt and the done wake says "checks passed", while the
  earlier task's check still fails on that head: the fix that the 0.5.0
  notes named for the next release is not in 0.5.1 and moves to a later
  release
- the other known limits of 0.5.0 still apply

## 0.5.0

Plans that carry a run to the end. The plan carries fix rounds,
re-reviews, follow-ups and merges without the orchestrator's hand, and
builders and reviewers can take several tasks. A run with a plan that
stops moving while it owes work wakes the orchestrator. A run removes
the worktrees it no longer needs when it ends. A first run is belay
init, then belay run --interactive, with nothing copied.

Upgrade warning (from 0.4.0)
- a Claude Code builder starts in a folder of its own under the data
  folder (.belay\workers\<id>\home), not in its task's worktree. The
  folder that holds the run's worktrees is added to its session, and it
  works in its task's tree by path. Codex workers, reviewers and workers
  with no tree of their own start where they did
- a Claude Code worker is refused a task whose tree another worker holds
  a work lease in, or works in; the refusal names the holder and what to
  do
- a plan runs up to 10 builds at once, up from 4. Set
  "max_parallel_builds": 4 to keep 0.4.0's limit
- at the end of a run belay removes the task trees it can prove are
  finished and the run's integration tree. Branches are never removed:
  merge from belay/integrate/<run>, not from the folder. Set
  "keep_task_worktrees": true to keep every tree
- at the start of every run belay removes, by the same rules, the
  finished trees earlier runs left behind (a crash, Ctrl-C, a fast close,
  and every 0.4.0 run's integration tree), within 30 s plus up to 5 s;
  Ctrl-C there stops the run starting
- belay's default fix hard cap (5) no longer refuses a fix; past it the
  fix is made and the notice says so. Only a fix_hard_cap set in the run
  spec refuses
- a merge is refused while another done task on the same branch (work
  made with tree_of) has work that is not held: its review refuted it or
  has not answered, its fix has no review, or its plan asks for a review
  that was never made
- a commit a task added that carries a Co-Authored-By trailer or a
  "Generated with Claude Code" footer fails the task's check, with the
  command that rewrites it. Set "allow_commit_attribution": true to allow
  them
- tasks belay creates have readable ids (<work>-fix-1,
  <work>-conflict-1, <work>-followup-1, <work>-review); scripts that
  expect uuids for them need a change
- a held review's should-fix findings go to the work's own builder, in
  the work's own tree, once the work has merged
- the orchestrator's task_list is lean by default and lists this run's
  tasks; status lists this run's workers. view: "debug" returns whole
  rows
- the orchestrator is no longer offered memory_timeline, memory_list,
  memory_delete or memory_stats; use memory_search with a query (it can
  sort newest first), or status
- removing a merge check that the spec, the config file or the operator
  set needs a reason and is recorded; "merge_checks_locked": true refuses
  the orchestrator's changes
- stopping an idle Codex worker ends it; a message to it is refused until
  it is restarted
- a worker's permission mode must be one of auto, default, acceptEdits,
  plan or dontAsk; bypassPermissions is refused
- the store keeps schema version 3; the first 0.5.0 run adds columns and
  indexes in place. Back up .belay\ first: going back to 0.4.0 has not
  been tested
- both orchestrator prompt templates changed and carry
  <!-- belay-prompt 0.5.0 -->. A run with no spec, or with brief_file,
  picks them up. A copied prompt still runs, with a warning that it is
  stale; write it again with belay prompt --interactive (or --headless)
  --out <file> --force

Added
- a share label on a build step: tasks with the same label are built one
  after another by one builder the plan spawns, each in its own tree
  with its own review and merge (Claude Code builders only)
- a share label on a review step: tasks with the same label share one
  reviewer the plan spawns; each keeps its own review and verdict
- a build or review step that names an existing worker waits while it is
  busy or paused, with no time limit, and belay brings it back if it died
  or belay stopped it
- a plan's review step can list up to four reviewers, each making its own
  review; the work merges only when every review of its current head
  holds
- one review over several tasks, with a verdict per task
- a review the orchestrator creates can name its reviewer as a plan step
  does; belay hands it out once every task it judges is done
- reviewers are told to try to refute the work, and to check that each
  new test fails without its change; a review the plan makes lists the
  other work in the run
- a plan can spawn its reviewer on Codex (not a shared one)
- task_create with preview: true answers what the batch would do (start
  order, side-by-side tasks, the workers its plans would spawn, named
  workers' context size, any refusal) and writes nothing
- a task_create answer that creates planned work says how many builders
  and reviewers the plans will spawn, and the run's live and parked
  workers; status shows each worker's context size
- merge_checks: commands every merge of the run must pass on the merged
  head, set in the spec, as run.merge_checks in belay.config.json, or by
  the orchestrator; every change is recorded
- max_conflict_rounds (default 3): conflict fixes the plan makes have
  their own bound, apart from max_fix_rounds
- fix_from_review takes worker_id
- prices in belay.config.json: your own token rates per model; belay
  settings shows the table
- a refuted review's fix goes back to the builder, is re-reviewed by the
  reviewer that refuted it, and merges on a hold
- a fix of work that had already merged is merged in turn, and its
  merged head checked again
- a merge runs, on the merged head, the checks of every task whose
  commits it carries, into the run's branch and into a branch of yours; a
  command dropped because a run merge check covered it is run as well
- builds, reviews and fix rounds start while another task's merge runs;
  merges still run one at a time
- at max_fix_rounds the plan stops making fixes and wakes the
  orchestrator; a fix_from_review then adds a round the plan carries
- belay reports a task's commits whose subject is over 72 characters or
  that have no body, as a fact, never a failure
- wakes when a run stops moving: in a planned run that is not done and
  where nothing moves, the orchestrator is woken after two minutes with
  what waits, and reminded at 4, 8 and 16 minutes and then every 30
  minutes while nothing changes (see Known limits for what this misses)
- the orchestrator is told when belay cannot read its store
- a Claude Code worker whose stream goes quiet while it owes a reply,
  with no tool call open, is marked silent; one the plan gave the task is
  restarted once on its session (silent_after_ms, default 300000 ms,
  180000 to 3600000 ms, that is 3 to 60 minutes)
- belay tasks says why a task waits, a step queued behind a busy worker
  included; after 30 minutes belay notices names the worker and what it
  holds
- the wake plugin's status line says when the wake channel is down
- a plan's merge whose head fails the check of an earlier task that has
  no plan or no fix step raises an exception wake naming that task, the
  merge, the head and the way out
- status with done_full: true answers a closing report: the merged head
  and the command that lands it, a line per work, open should-fix
  findings with the reviews that raised them, what did not merge and why,
  and the cost
- after its head line, the done wake carries counts that are never cut
- belay notices shows the merges a run made
- the /orch panel and band show what belay and each agent are doing, and
  say why the activity line is absent when it is; the panel finds its
  run again after /resume
- belay run prints a line when the run-end tree clean-up starts, with the
  number of trees, and lists the trees it removed and kept
- an interactive orchestrator's spend is shown as an estimate from its
  transcript; it never counts toward budget_usd
- belay prompt; belay init --spec and --gitignore; belay --version;
  before the first run, belay doctor says not set up, not ready or ready

Changed
- a worker's turn that belay did not start (a queued message, a
  background task finishing, a message from another session) counts as
  a turn: the stall check, the idle close, the lease keep-alive and
  worker_wait read such a worker as busy
- a review step queued behind a busy named or shared reviewer is a wait
  on that reviewer, not work nobody is assigned; the idle close reads
  task states again before it names open tasks
- a follow-up the plan's follow_up step has written and is assigning is
  no longer reported as a stall; before a hand-back's stall wake is sent
  the tasks it names are read again, one now assigned or no longer open
  is dropped, and a wake with none left is not sent
- a reviewer sitting in a tree while it reviews other work no longer
  occupies that tree, so a builder's follow-up there is not refused; a
  reviewer mid-review of that tree still occupies it
- a reviewer is told to work outside the reviewed tree by absolute path,
  git -C and cd <tree> && <command> in one call
- the refusal for a reviewer whose tree comparison could not be read
  names the cause
- a task whose run merge checks did not finish is not halted, and the
  wake says the plan's merge runs them; a merge whose checks did not
  finish says the head is unchecked and to run integrate again; a check
  cut again is told that one longer than the 540 s budget must be split
- a merge refused because the plan's own merge holds the branch says
  those tasks are the plan's and nothing is needed from the caller for
  them
- the plan does not retire a worker whose hand-back is not evaluated yet
- a hand-back left unevaluated by a stop before its turn ended is
  recorded, and the turn-end wake says it could not be evaluated and
  names the call that evaluates it
- outside file paths, every look-alike of a quotation mark in text a
  worker supplied is made a plain quote in a wake, and format characters
  are removed
- every wake path we know of passes the text a worker, a hook or git
  supplied through the same cleaner, and sets it between quotes
- the interactive launch check starts at the first prompt to the model:
  a slash command before it no longer counts as the first message, and
  quitting before one exits 0
- a /model typed before the orchestrator's first reply is recorded and
  shown in the exit text, not failed; the check reads nothing after the
  first reply
- a task_create batch can leave a tree to the build step when the task's
  plan spawns its builder and the tree is cut from HEAD; the fixed limit
  of four trees per call is gone, and a call out of time for any other
  tree fails with E_TIMEOUT and writes nothing
- tasks with overlapping files_owned and no dependency between them build
  side by side, each in its own tree
- before a tree is removed, the second safety check re-reads the
  directory listings the first walk found instead of walking the tree
  again
- task and integration folder names are short, and git runs with long
  paths
- a Codex command may run 20 minutes before the stall check stops
  counting it as movement
- a restart is refused while the old process may still be running
- a worker is launched only in auto, default, acceptEdits, plan or
  dontAsk, at spawn, restart and resume; a session that reports another
  mode than it asked for (beyond auto falling back to default) is stopped
  at start-up; a headless orchestrator is held to the mode it asked for
- the store owner's loopback port closes a connection at its first line
  that is not JSON, and an operator claim there must carry the owner's
  secret (owner.lock/tcp.secret in the data folder)
- the orchestrator cannot resume, stop or cancel the task of a worker
  the operator paused
- a Codex reviewer is launched with Codex's project-instruction limit set
  to 0, so it should not load the reviewed tree's AGENTS.md (not checked
  against a real Codex)
- a worker is refused the review of work it wrote: this now covers every
  fix of the work, every other task on the work's branch except a
  follow-up (which has its own review; a cancelled follow-up: see below),
  and a reviewer whose writes are, or cannot be ruled out to be, in a
  judged head
- a worker that held a cancelled follow-up is refused the review of other
  work on that branch, since the commits it left there ride the next
  merge; the rule goes by who held the task, not by who committed, and the
  refusal says to give the review to a different worker. The writer of a
  follow-up can still review the work it follows
- a Codex worker that exits cleanly right after finishing a turn is
  recorded idle, not dead and then idle, when its exit is handled before
  its last output (two timing gaps remain: see Known limits)
- worker_stop, worker_message and worker_last_reply refuse unknown
  arguments
- belay's merge commits are titled "belay: merge task <id> (<branch>)"

Removed
- the refusal at belay's default fix hard cap
- the fixed limit of four trees in one task_create call
- memory_timeline, memory_list, memory_delete and memory_stats from the
  orchestrator's tools

Fixed
- a slash command such as /model typed before the first message made the
  launch check end a healthy interactive session about 15 s later
- a /model switch made an interactive run whose work had merged exit as
  failed
- an evaluation that started before a hand-back could be counted for the
  work handed back; it is refused and run again
- a merging row left by a dead process held the plan's merge, and was
  named as the merge holding the branch

Measured
- four unattended runs on builds of this release. Three had ten items of
  work each. Run A: 20 minutes, 31 tasks, 17 merges, one wake (the done
  wake), about $10.5. Run B: 65 minutes, 39 tasks, 15 merges, one false
  wake (a follow-up being assigned was reported as a stall, fixed in this
  release), about $25. A pilot: 14 minutes, one wake, about $3.5. Run C
  had twelve items, on a build two fixes before this release (before the
  change that refuses a cancelled follow-up's holder a review, and the
  change that keeps a Codex worker's rows consistent at its exit): 59
  minutes, 52 tasks, 20 merges, six refuted reviews each answered by a
  fix whose re-review held, seven follow-ups, about $27. Its three wakes
  were all real events (two worker escalations and the done wake), with
  no false wake and no stall wake. All 52 hand-backs were evaluated, and
  each of the 20 merged heads passed its checks again. It cancelled no
  follow-up, so the cancelled-follow-up rule above was not exercised.
  Four runs are a pilot, not a benchmark
- the test suite on the release head, run on 2026-11-29: 8,395 tests, of
  which 8,393 passed, none failed and 2 were skipped; the timing budgets
  26 of 26; the panel plugin's own tests 374 of 374. The public CI on
  GitHub's hosted Windows runner is a separate check and is not covered
  by these figures. Its first run found two problems the local suite
  had not (a test that assumed Claude Code was installed, and the
  order of a Codex worker's exit and its last output under load); both
  were fixed before this release. Tests no longer depend on whether the
  temp folder's path is written short or long, the CI time limit was
  raised, and two timing-dependent tests were made deterministic
- not measured: whether belay gives better results than native Claude
  Code agents

Known limits
- a headless run can close inside a long orchestrator turn that has
  written no text or tool call for longer than mcp_tool_timeout_ms
  (default 2 minutes)
- a host sleep is not detected: silence, lease and merge clocks run on
  wall time
- a worker waiting on its own background command between turns reads as
  idle
- a worker's writes (Edit, Write and shell commands) are not fenced to
  its tree
- merges run one at a time, and all the check commands of one merge share
  one 540 s budget
- a merge made by hand is accepted for unreviewed or refuted work and
  records no review state; belay worktree merge skips the run's merge
  checks
- holes remain in the rule that a worker is refused the review of its own
  work
- a plan's re-review refused for self-review can leave the plan halted: the
  wake can lose the word "integrate", and after a different worker's
  review holds, the plan sends no further wake until the orchestrator
  merges with integrate
- a run with the plan off gets no stall wake and no closing report
- a refused review waits: a refused plan step wakes the orchestrator
  once, and the work stays halted until it acts
- a worker stopped with belay worker stop is not reported to the
  orchestrator
- starting a run again with the same run id overwrites the first
  launch's run.json, and the new orchestrator is not told about the
  existing tasks
- Codex: a project-root Codex worker can write .belay, two writers in one
  tree are possible, cost shows $0, model and effort are not recorded,
  token counts across resumes are not verified, no guards and no pause
- a large run's task_list can pass Claude Code's limit for one tool answer
- some wake messages quote git output without marking it, a file path
  keeps look-alike quotes, and a long id can cut a wake's pointer to the
  detail; tool answers to the orchestrator are not cleaned
- a passing merge of halted work into another branch of the run lifts
  the halt while the run's own head stays red; a headless run that ends
  with a red head exits 0 with no console line
- a merge with evaluate: false and one passing check of its own lifts a
  red-head halt and the done wake says "checks passed", while the earlier
  task's check still fails on that head; a fix is planned for the first
  release after 0.5.0
- Codex, timing-dependent: a message sent in the instant after a Codex
  worker's process exits can start the next process before the exit is
  settled, and a worker_wait can answer "dead, exit 0" when a clean exit
  arrives before the end of its turn, though the row then becomes idle
- a hand-back made inside a running turn is evaluated only when the turn
  ends; one still unevaluated when the run closes, at its time bound
  included, is not named at the close
- policy: null on a follow-up the plan made answers success, but the plan
  may still hand its review out; a cancelled follow-up still counts
  toward max_follow_ups
- a fix the plan makes for a merge conflict or a failing merge check
  merges with no review of its own: the work's holding review covers it
- the closing report's orchestrator cost can be lower than the recorded
  one
- in one rare case the first stall wake comes at 4 minutes, not 2, and a
  second stall on unchanged tasks can go unreported until about 46
  minutes
- task checks and merge checks run without a shell: npm and npx start
  only when npm is installed beside the Node that runs belay
- Windows only

## 0.4.0

Plan-first runs: the orchestrator sets a plan for each task, and belay
builds, reviews, fixes, re-reviews and merges the work on its own, waking
the orchestrator only at the fix-round limit, an escalation, an exception
and once when the work is done. Notes are on by default under a derived
project name, and a worker's first message lists the notes closest to its
task. A restart resumes the worker's session, and belay commits a Codex
worker's changes at hand-back.

Upgrade warning (from 0.3.3)
- every run now takes belay's default plan: each work task is built by a
  spawned coder, reviewed by a spawned reviewer, fixed by its builder,
  re-checked by the reviewer that refuted it and merged into
  belay/integrate/<run> once its review holds. The orchestrator is no
  longer woken by each hand-back. Set "policy": null in a run spec to keep
  0.3.3's flow, or set your own default as policy in the spec or
  run.policy in belay.config.json
- under a plan, a merge conflict and a failed or unjudged evaluation go
  back to the builder as fix rounds and count against max_fix_rounds; at
  the limit belay stops the task's steps and wakes the orchestrator
- notes are on by default. A run with no memory.project takes its project
  name from the origin remote (owner-repo), else the folder name, prints
  it and records it on the run. Turn notes off with belay settings
  memory.notes false, or "memory": null in a spec
- with notes on, the run-close scrub (Haiku 5.5, capped at $0.10 and
  300 s) runs at every close that has new notes to compare
- the note index in each worker's first message is on with notes (up to 3
  notes, 1,600 bytes), and every notes worker's first message carries a
  short guide to reading notes; set memory.first_message_index false to
  leave the index out
- the semantic weight of hybrid search (memory.alpha) is 0.5, up from
  0.3, so search results order differently. Runs recorded before keep
  their own value
- turn records (each worker turn's last text) are no longer written; set
  memory.turn_rows true to keep them. A restart reads a worker's last
  turns from its own stream instead
- worker_restart and belay worker restart resume the worker's session
  whatever its age; 0.3.3 started a fresh session after 55 minutes (25 for
  Codex)
- belay commits a Codex worker's changes in its task's worktree when it
  hands back, with your repository's git identity, and runs your hooks
- belay init writes memory.project into a new belay.config.json and, in a
  terminal, asks whether to download the embedding model. Scripts should
  pass --no-fetch (or --fetch)
- a worker spawned without a named id gets a readable one, such as
  coder-1 or reviewer-2, instead of a uuid; workers a plan spawns are
  named bld-... and rev-...
- a Claude Code worker's writing git stash command is refused, and each
  worker's TEMP, TMP and TMPDIR point at a temp folder of its own
- the store moves to schema version 3 on the first 0.4.0 run, in place.
  0.3.3 refuses a version 3 store: back up .belay\ before upgrading if you
  may go back
- copy the orchestrator prompt template again, or use brief_file; the
  templates now carry <!-- belay-prompt 0.4.0 -->, describe plans, and
  tell the orchestrator to wait for wakes, with worker_wait only a short
  check (it now defaults to 5 s)

Added
- task plans: task_create takes a policy naming the steps belay takes for
  the task (build, review, fix, re_review, integrate, follow_up). A task's
  own plan wins over the run's field by field; a field set to null keeps
  that step for the orchestrator, and policy: null hands the task back
- the done wake: once every task is done, every planned task reviewed and
  merged, and the merged head's checks passed, the orchestrator is woken
  once with the branch and head. Exception wakes and the done wake carry
  a digest of the steps belay took since the last wake
- a worker can escalate in its hand-back (result.escalate), which wakes
  the orchestrator and holds the task's planned steps
- a headless run under a plan wakes the orchestrator once at 80% of its
  time bound
- max_parallel_builds in the run spec (default 4) caps a plan's builds in
  flight; workers a plan spawned are stopped once their work is merged
- a builder or reviewer the plan gave a task that dies unexpectedly is
  restarted once; the orchestrator is woken only if that did not work. A
  worker you kill with belay worker kill is never restarted
- memory_queries on task_create: up to four short search lines per task,
  which the note index matches notes against. Review, fix and follow-up
  tasks inherit them. A note is listed when it is close to a line or very
  close to the whole task text; the thresholds are levers
  (index_min_relevance, index_min_relevance_spec, index_spec_only_floor,
  index_max_notes)
- a conflict forecast: when a hand-back passes, belay checks whether its
  branch would conflict with the integration branch and says so in the
  wake
- belay status shows each task's plan and belay's steps with each turn's
  cost; belay receipts shows the steps too, and both show checks that
  failed and then passed on one tree
- belay agents shows each worker's start and exit times
- a model switch Claude Code makes on its own is recorded on the worker's
  or headless orchestrator's row and shown in status, agents and receipts
- belay init --fetch and --no-fetch; a run refused for a missing
  embedding model says how to run without it
- the run receipt lists new files in the drive-root tmp folder

Changed
- the orchestrator prompts teach plans and notes only; they no longer
  teach the older memory tools
- the panel reads through one belay process per refresh: every 5 s with
  the pane open, 10 s for the band alone and 60 s once the run has ended,
  instead of 20 to 35 processes a minute
- the panel has a new look: a header card, accent headings and colour on
  state only
- wakes held back while an interactive session cannot take them (for
  example while the session switcher is open) are kept in order and sent
  later, and the status line says they are held; a halting exception or a
  death under a plan is delivered at least once, with a ref that names a
  repeat
- a restart's cost is counted from the session total Claude Code saved at
  the worker's last graceful exit, so a resumed session is not counted
  twice
- a fix round that needs a merge or rebase for a Codex builder goes to a
  Claude Code coder in the same tree; reviewers stay Claude Code
- a Codex hand-back belay could not commit because of a hook is a fix
  round; any other commit failure wakes the orchestrator once. A
  hand-back that adds a new file with a secret-looking name is not
  committed, and the refusal names the paths
- running out of time while ranking the note index never pauses a run or
  refuses a spawn; the worker is told the notes could not be ranked
- a dependent task's tree is cut from the integration branch once its
  dependencies are merged
- worker temp folders are removed when the run ends, kept for workers
  still running, and swept for crashed runs
- the tmp guard also covers redirects, wrappers, scripts that name the
  drive-root tmp, and the PowerShell tool

Fixed
- a restart whose resume fails before the worker is ready falls back to
  a fresh session once, with one process at a time and no dead row
  between the two attempts, and reports the failed launch's exit code and
  first error line; a resume that died before it was ready is not counted
  as a turn
- orchestrator output read after a run settled is appended to the run's
  own stream files, never to a closed file handle
- a cancelled worker_wait is not answered and claims nothing
- the nvidia-smi probe has its own timer, so a wedged GPU driver cannot
  hang it
- the reranker fetch hint is given only when an ONNX reranker's model
  file is missing or wrong

Measured
- on the last two release candidates, ten headless runs of the same
  7-ticket build of a small command-line product were started under the
  shipped plan. Five are counted; three that showed defects since fixed (a
  false stall wake, and a note index that listed nothing) and two stopped
  before they finished are not. The five cost about $7 to $10 each. In
  two the orchestrator's only wake was the done digest; in three it was
  also woken at the fix-round limit by a merge conflict that kept
  recurring. A pilot, not a benchmark
- in two of the counted runs, on the release code, every one of the 40 spawned
  workers got 1 to 3 notes listed, about 60% of them on-task by one
  reader's judgement; reviewers opened listed notes, builders did not
- the restart cost rule was measured on Claude Code 2.1.321: a graceful
  exit saves the session total and a kill saves nothing
- the full unit, conformance and budget suite and the plugin suite passed
  on the final release candidate, whose code differs from this release
  only in its version strings
- not measured: whether plans or the note index give better results than
  0.3.3's flow or than native Claude Code agents

Known limits
- the note index is built when a worker is spawned or relaunched. A task
  handed to a running worker, such as a fix round sent back to its
  builder, gets no index
- the index thresholds were set on one project with the default embedder.
  With another embedder, or keyword search only, no note passes them and
  the index lists nothing
- the hybrid search weight of 0.5 rests on relevance labels made by a
  model and not yet checked by hand; it is provisional
- the restart cost rule depends on what Claude Code saves at exit, measured
  on 2.1.321; a later version that saves it differently could make a
  resumed worker's cost wrong
- a Codex restart whose thread the server has expired, and that fails
  only after it started, gets no fresh fallback
- a plan the orchestrator gives a task replaces the run's plan field by
  field, so a partial plan on a hand-made fix can leave out the review
  and merge steps
- a model switch in an interactive orchestrator is not recorded
- Codex workers cannot be paused or parked, and the push, stash and tmp
  guards do not cover them
- Windows only

## 0.3.3

Spending limits, merges into your own branches with your approval, and a
tighter boundary around workers: a smaller environment and, for Claude
Code workers, no pushes and no writes to the drive's /tmp. Many fixes to
waits, wakes, stops and process checks found in trial runs and a review of
the code. New limits are off or ask first by default.

Upgrade warning (from 0.3.2)
- workers and the orchestrator now get an allowlisted environment instead
  of everything in your shell. Credentials and billing variables
  (GH_TOKEN, ANTHROPIC_API_KEY, OPENAI_API_KEY, ANTHROPIC_BASE_URL and the
  like) are no longer passed; the Claude Code sign-in token
  (CLAUDE_CODE_OAUTH_TOKEN) is kept on purpose. Name extra variables in
  BELAY_ENV_ALLOW (comma-separated, for example JAVA_HOME,VIRTUAL_ENV);
  credential and billing names there are refused, and so is every launch
  while the list names one. A launch whose Claude Code session is not
  signed in through your subscription is refused
- workers no longer get the SSH agent socket (SSH_AUTH_SOCK); the
  orchestrator keeps it
- a Codex worker that signed in through OPENAI_API_KEY no longer can, and
  BELAY_ENV_ALLOW cannot pass it; sign Codex in with codex login
- a Claude Code worker's shell command that pushes (git push, and gh
  commands that write to GitHub) is refused, and so is its write to the
  drive's /tmp (C:\tmp), which a native program reads as the drive root
  rather than the session's temp folder. Codex workers are not covered
- a merge into one of your own branches (any branch that is not belay's)
  asks for approval by default (merge_into, below), and a run no longer
  merges another run's work unless its spec sets cross_run_merge
- copy the orchestrator prompt template again, or use brief_file; the
  templates now carry <!-- belay-prompt 0.3.3 -->
- the orchestrator's tool listing is larger (up to 20 KB): its tools
  describe budgets, follow-ups and user-branch merges
- belay status exits 1 for a run id that names no run, and workers,
  tasks, diff and usage refuse an unknown run id
- a committed data_dir that points outside the repository is refused;
  belay config, init and doctor say so
- scripts may need a change: --fix is refused by every command but belay
  doctor, and the worktree verbs refuse an option they do not take

Added
- budget_usd for a run (in the spec, or run.budget_usd in the config),
  off by default: when spend reaches it, belay pauses the run and wakes
  the orchestrator, and status shows the budget beside the spend. Tasks
  can carry a budget too. A turn still running is shown as a labelled
  estimate, and budget_counts_in_flight counts it against the budget.
  Codex workers' cost is treated as unknown, not free
- merge_into in the run spec ("ask" by default, or "allowed"): integrate
  can merge into a branch of yours on a detached head, and moves it only
  after approval and passing checks. A headless run is approved through
  belay pending, approve and deny; an interactive run records that you
  approved in chat. Conflicts stop and leave the tree clean; belay never
  forces or pushes
- cross_run_merge in the run spec (off): without it, integrate refuses
  work another run made, and the refusal names each task and why
- task_create can make a task's worktree in the same call and take a
  batch of tasks; a batch is all or nothing and removes any tree it made
  when a row is refused
- follow-ups: a held review can spawn a follow-up task for its should-fix
  findings, with its own tree, capped by max_follow_ups (default 1); it
  is not a fix round and never gates the work it follows
- review wakes carry the verdict, the counts and the finding titles, and
  reviewers are asked for a severity and a title per finding
- belay worktree prune: removes the task trees of runs whose run process
  is gone, as a preview unless --yes; it lists the refs that keep a
  removed tree's head (refs/belay/kept/), --yes --drop-pins drops those
  one of your branches already reaches, and --run limits it to one run
- every worker is told the tools it has, and what narrowed them when
  that is known
- the run receipt records which belay build wrote each run epoch and the
  run process's own build, and a check's environment is recorded with it
- notices list retrieval failures (search stages that failed, a corrupt
  model file, a stop cut off at run end) and say when the search log was
  off; receipts show the retrieval tier a run used, and each embedder
  re-load at a resume
- Codex workers: a prompt too long for the command line is sent on stdin,
  and belay sets only what it must on a launch (execpolicy rules off, the
  belay server required, effort only when the spawn names one, a fixed
  list of features off) and leaves your model, provider and sandbox to
  your Codex config; the receipt records what it left

Changed
- a fix chain's rounds are counted on the original work, and refusals,
  fix_from_review and every wake name that work
- a task branch is treated as belay's only when a judged commit is on it
- an integrate step that stopped is never reported as passed
- memory search shows notes held for review after the ranked hits, and
  says when a page or the index budget cut them
- belay memory search applies the same default scope as workers' search
  and says which scope it used; turn records are left out of heavy
  reranking only where the default search cannot reach them
- a spec, config or memory import file saved with a UTF-8 byte order mark
  is read; belay settings keeps the config text as it was on disk
- belay embedder fetch and delete accept the names the Memory menu shows;
  embedder errors name the GPU model table
- the panel's profile toast names the key it wrote and whether a live
  run keeps its own profile; its download entry says what to run
- an operator-check refusal carries its reason to the command that was
  refused, and belay usage says why it is empty when the run's ledger was
  off
- an orchestrator lists and decides only its own run's permission
  requests, and another run's tasks, workers and trees are refused
- a reviewer's instructions are copied from a commit no worker wrote
- an orchestrator's memory writes reach only its own run's namespace and
  its project; a run with no project cannot write project notes or
  summaries
- belay status and diff run no repository program (fsmonitor, filters,
  external diff)
- belay memory stats refuses a run id, which it never used

Fixed
- a worker whose pid was seen dead is not revived by a reused pid, the
  run close tells a reused pid from a survivor by creation time, and a
  worker ended by the orchestrator's tree kill is attributed correctly
- belay stop no longer reports a worker killed when the kill was refused
  or left the process alive
- a broken orchestrator stdin pipe no longer crashes the run process, and
  a wake whose write failed is not marked delivered
- a pause that lands between a spawn and its launch discards the unstarted
  worker; spawn and restart are refused in a paused run
- the budget guard stays armed across a pause from another cause and
  re-checks when a resume settles; a lost usage write is not counted twice
- a write that meets a stopping store owner waits for the next owner, and
  pipe names follow the data directory's real path
- a dead embedder child is reported as an embedder failure on every later
  call, so on_embedder_failure applies
- the spawn register is judged by creation time and boot, and check
  commands and git calls in a worker's tree are recorded in it, so they
  cannot act as the operator
- a resumed or adopted Codex reviewer keeps its scratch folder writable
- stdio pipes of a finished worker are released, so a descendant that
  inherited them cannot hold the run open
- pipe and socket lines are decoded as UTF-8 across chunk boundaries
- a permission request left pending by a cancel expires
- belay wake-stream and embedder delete find the store as other commands
  do
- a hard reset during a run no longer locks every belay control command
  out: spawn-register writes are flushed to disk before they are swapped
  in, and an unreadable register file is judged by its pid and when it
  was written (moved to corrupt/ by the next operator write once its
  process is gone, still refusing while it may be alive); belay doctor
  names it
- a store owner no longer stalls as the machine-wide spawn register
  grows: its operator check reads each closed entry once instead of on
  every check, and the owner prunes closed entries (and entries a reboot
  left open), so a check no longer holds it past the ping that proves it
  is alive

Measured
- a settings check of 30 rows drove every retrieval setting, and the new
  run settings, through belay run with a stand-in for Claude Code; the
  defects it found were fixed before this release
- the acceptance rows on real Claude Code (worker launch and stop, run
  close, pause and resume, the worker guards, and a reranking smoke run)
  all passed on this line before its final fixes, and were not run again
  after them
- not measured: the new limits in a long parallel run

Known limits
- a headless orchestrator works in one long turn, so budget_usd counts
  its cost only when that turn ends, normally at run end (or as an
  estimate with budget_counts_in_flight); belay usage never shows it, and
  an interactive orchestrator's cost is not counted
- budget_usd is an estimate: Claude Code reports a worker's cost at the
  end of a turn, so a long turn can overrun it
- the push and /tmp guards match command text: a command built at run
  time, or a script written and then run, can escape them. They are
  Claude Code hooks, so a Codex worker has neither
- Codex workers still load $CODEX_HOME/AGENTS.md, and Codex adds a trust
  entry for each worktree to your config.toml
- from Git Bash, belay's control commands (stop, pause, approve and the
  like) can be refused by the operator check, because Git Bash starts them
  through a helper whose parent Windows cannot see; run them from
  PowerShell or cmd (the error now says so). 0.3.2 behaves the same
- avoid the left arrow key in an interactive orchestrator session: it can
  open Claude Code's session switcher, and wakes belay sends while the
  session is switched away can be marked delivered without reaching the
  orchestrator
- the panel starts a short belay process for each of its reads, about 20
  to 35 a minute while a session is open, and still copies the store
  about 25 times a minute after the run has ended; on Windows each launch
  leaves kernel file objects behind, so a long open session adds to
  kernel memory. End the Claude Code session once its run is over to
  stop it
- if the process that refreshes a spawn record is killed while the
  spawned process keeps running, that process's later children can pass
  the operator check once 60 s have gone by (as in 0.3.2)
- Windows only

## 0.3.2

Retrieval profiles: memory search can rerank its candidates with a cross-encoder
on the CPU, or embed and rerank on a GPU, chosen per run and per agent type.
The default is unchanged: cpu-fast, the same search as 0.3.1.

Upgrade warning (from 0.3.1)
- no default changes: with no retrieval setting, a run searches exactly as
  0.3.1 did (voyage-4-nano, keyword and semantic fused, no reranker)
- the first start after the upgrade fills a vector cache from the vectors
  already stored, inside the store owner's start: about 25 ms for a few
  hundred notes, about 1 s at 10,000 rows, several seconds beyond that. It
  runs again after a 0.3.1 belay writes to the same store. A command that
  connects during a start of more than about 5 s can fail with E_NO_OWNER;
  run it again
- the panel can now write settings: the Memory menu saves profile, routing
  and model choices to the config file (as belay settings does)
- the store keeps schema version 2; the first 0.3.2 start adds a table and
  two columns in place. Going back to 0.3.1 on the same store is not
  tested: back up .belay\ first

Added
- retrieval profiles (memory.profile): cpu-fast (the default, no reranker),
  cpu-rerank-light and cpu-rerank (a CPU cross-encoder reranks the top 50
  candidates), gpu-rerank-fast and gpu-rerank (a GPU reranker),
  gpu-balanced and gpu-recall-max (a GPU embedder and a GPU reranker), and
  custom (memory.embedder and memory.reranker). memory.profile_cpu is the
  profile a run takes when no usable GPU is found
- per-agent-type routing (memory.routing, memory.routing_cpu): reviewers,
  coders or the orchestrator can search with different models
- the GPU models run on llama.cpp with Vulkan, an opt-in install into
  belay's cache: belay embedder fetch --gpu installs the pinned runtime,
  belay embedder fetch --gpu --model <id> a GPU model, and
  belay embedder fetch --reranker <id> a CPU reranker. Nothing GPU-related
  is installed or loaded unless a profile asks for it. belay embedder
  delete removes a model nothing in the project uses
- the routing is pinned once at run start and recorded on the run. A GPU
  routing is checked against free VRAM (memory.vram_headroom_gb, default
  0.75) before anything loads
- loud fallback (memory.on_heavy_failure): fallback (the default) moves the
  run to the CPU profile and says so in one notice; pause turns the
  failure into an error instead (at run start, the run does not start). A search caught by an owner stopping is answered once
  from the fallback tier, labelled
- memory.on_heavy_behind: when a GPU embedder has notes left to embed at
  run start, wait (the default) embeds them first (belay memory embed
  --model <id> does the same by hand); fallback runs on voyage-4-nano for
  that run and keeps the reranker
- the reranker warms up at run start. While it loads, a search returns the
  fused order marked as warming instead of waiting. Each warm-up is
  recorded and shown in belay status, the run receipt and belay agents; it
  never wakes the orchestrator. A reranker whose process is gone is warmed
  again, and a failed warm-up is retried once
- the panel shows one line per retrieval model with its state, and the
  Memory menu (Profiles, Routing and Models tabs) to change them. belay
  memory menu offers the same from the command line
- long notices and menu text wrap to the pane instead of being cut off
- the search log (memory.search_log, off by default): records each search's
  query, candidates and reranked order for evaluating retrieval, capped at
  memory.search_log_cap_mb (500 MB, oldest runs pruned first). It keeps
  query text in the store, which is why it is off. belay memory search-log
  --export writes it out
- a vector cache keyed by model, revision, dimensions and text template,
  so a note embedded once by a model is not embedded again

Fixed
- a worker process seen dead stays dead for the rest of the run, so a process id the system reuses cannot make it look alive again; the wake
  carries the same fact, an orphan whose id may have been reused is checked once in the background, and a starting worker whose
  process is gone is not restated
- after a restart or a crash during a run, belay could mistake the
  system's own processes for ones its workers spawned, and then refuse
  every operator command that needs the operator check (memory search,
  notices and others) from any terminal, with a generic error. A spawn
  record from before the current boot is now ignored, every recorded
  lifetime ends at most 60 s after its process was last seen alive, the
  headless orchestrator's record is refreshed while it runs, and a run
  closes only the records of its own workers. Records left by an earlier
  belay close at their write time plus 60 s on the first start

Measured
- three real runs on 2026-10-30, one per device mix: a CPU reranker, a GPU
  embedder with a CPU reranker, and a GPU embedder with a GPU reranker.
  In each, every search had its candidates reranked by the expected model,
  and GPU memory stayed within the estimate (2,622 and 5,372 MiB against
  estimates of 2,629 and 5,411 MiB)
- not measured: whether reranking or a GPU embedder gives better results
  than cpu-fast. The default stays cpu-fast until that is measured

Known limits
- the GPU models of a run share one child process; if it fails, every GPU
  role falls back together
- on an 8 GB card the larger GPU profiles leave little room: other
  programs using the GPU can make the start-of-run check refuse, and the
  run then takes its CPU profile
- the warming state (a search served while the reranker loads) has been
  seen only in tests, not in a real run
- GPU retrieval is tested on one NVIDIA laptop GPU with Vulkan
- Windows only
- the panel's Models menu does not download: its download entry shows the
  command to run in a terminal, and for a GPU model it leaves out the
  runtime step (run belay embedder fetch --gpu first). Clearer wording
  comes in 0.3.3
- choosing a profile in the panel saves it for the next run; a live run
  keeps the profile it started with, and a run spec that sets
  memory.profile overrides the config. The panel does not yet say so
- belay memory menu lists rerankers by short name, but belay embedder
  fetch --reranker takes the full id (for example
  Alibaba-NLP/gte-reranker-modernbert-base), and belay embedder delete
  takes the model id alone, without --gpu or --model
- a spec or config file saved with a byte order mark (Windows PowerShell's
  Set-Content -Encoding utf8 writes one) is refused as invalid JSON; save
  it as UTF-8 without a BOM
- a rare race when an orchestrator exits at the moment belay writes to it
  can end the run with a broken-pipe error; fixed in 0.3.3
- if the process that refreshes a spawn record is killed while the spawned
  process keeps running, that process's later children can pass the
  operator check once 60 s have gone by

## 0.3.1

Parallel work: belay now gives each task its own git worktree and branch,
merges finished work into an integration branch and checks the merged
result, so one run can work on many tasks at once.

Upgrade warning (from 0.3.0)
- fix rounds are no longer capped by max_fix_rounds. Past it, a new fix
  task carries a notice to the orchestrator instead of being refused. The
  only refusal is the new fix_hard_cap: 5 by default for a run with no
  timeout_ms, none for a run with one. Set "fix_hard_cap": 2 in the run
  spec to keep 0.3.0's limit
- the orchestrator can merge into any branch it names, your checked-out
  branch included, with no approval step. Keep work on the integration
  branch and merge it into your own branches yourself (see Known limits)
- copy the orchestrator prompt template again, or switch the spec to
  brief_file (below). Both templates changed (worktrees, integrate, fix
  rounds, reuse of workers); they now carry <!-- belay-prompt 0.3.1 -->,
  and belay run warns when your copy is older
- researcher workers get Read, Glob, Grep, WebFetch and WebSearch, and no
  shell. Coders, testers and reviewers keep the six tools. Change a type's
  list with agents.<type>.tools in the config file
- shell commands that stop processes by name (taskkill /IM, Stop-Process
  -Name, pkill and the like) are refused for workers and for a headless
  orchestrator; stop a process by its exact pid
- a headless orchestrator has a shell, but belay commands it runs are
  refused as the operator; the interactive orchestrator acts as you
- workers are no longer shown lease_renew, checkpoint_write, status or
  memory_stats (no worker called them; the adapter renews leases itself).
  permission_list and permission_decide are shown to the orchestrator only
  when the run spec sets "permission_prompt": true
- a review task is refused to a worker that held a lease on the work it
  reviews
- a message to a worker is refused as busy while that worker is being
  stopped, restarted or resumed
- the orchestrator's task tools and worker_spawn answer with compact rows
  by default (view: "debug" gives the full row); memory_search answers in a
  compact view with one relevance figure, and flags results below a
  measured relevance floor
- belay run removes each finished, clean task worktree when the run ends,
  and reports the ones it kept
- the store keeps schema version 2; the first 0.3.1 run adds a table and
  columns in place. Going back to 0.3.0 on the same store is not tested:
  back up .belay\ first

Added
- a worktree and branch per task: the orchestrator's task_worktree makes,
  removes and reports one from a recorded base, and spawns, checks and
  reviews default to the task's own tree. Tasks in separate worktrees may
  own the same files; belay reports the overlap. From the command line:
  belay worktree create|remove|merge and belay worktrees
- integrate: merges each finished task into an integration branch at the
  commit that was judged, never past it, checks the merged head, and
  reports conflicts, what landed and what was left out. It can run extra
  checks of its own on the merged head (integrate checks), and can force a
  merge past failing checks with a stated reason, which is recorded
- run lever max_parallel_evaluations: caps how many task checks run at
  once; the rest wait for a slot
- belay checks a worker's hand-back as its turn ends and puts the result
  in the orchestrator's wake; fix_from_review makes the fix task for a
  refuted review; task_cancel; worker_last_reply; git_read, read-only git
  that belay runs for the orchestrator
- brief_file in the run spec: belay wraps your brief in its own current
  template, so an upgrade refreshes the prompt
- cost estimates: a worker killed in the middle of a turn has that turn's
  cost estimated from its stream, labelled as an estimate and kept apart
  from the cost Claude Code reported; belay agents and belay receipts show
  both
- check history: each task's check commands and how they changed between
  rounds, in the integrate answer and the run-end summary
- fix-round notice: past max_fix_rounds, the fix task's answer, the
  refuted review's wake and task_list carry the round count
- the orchestrator's shell: Read, Glob, Grep, Edit, Write and Bash, plus
  git_read. At the close belay ends what the orchestrator's shell left
  running, by exact pid, never belay's own processes or workers
- tool lists per worker type (agents.<type>.tools); a spawn may narrow its
  type's list, never widen it
- reviewers write their probes to a scratch folder per run, outside every
  worktree, and a change to the tree under review is flagged at the
  hand-back; keep_review_scratch keeps the folders after the run
- stop_idle_on_done stops a worker once its task is done and it is idle

Fixed
- a hand-back missing a field the task requires is refused, naming the
  missing fields, and the worker is told the required fields up front
- a worker killed mid-turn no longer shows that turn as free (see cost
  estimates)
- a check that finds every evaluation slot taken now waits for one instead
  of being refused
- task worktrees were left behind at the end of a run: clean ones are now
  removed, and before the close a headless orchestrator is told once which
  trees would be kept as dirty or off their branch
- a shell command that stops processes by name could reach any process on
  the machine, belay's own store owner included: such commands are refused
- a reused process id could be read as a live worker, run, merge or store
  owner: belay now checks the process creation time it recorded
- a store owner that is stopping finishes the calls it accepted and sends
  their replies, and turns new ones away so the client re-runs them
- a read copy taken while the owner writes is retried for a time budget;
  a torn copy is detected and taken again instead of giving a wrong answer;
  and a copy no longer stops an owner from writing (an owner elected during
  a copy could open the store read-only)
- a git trace file left in the temp folder by a belay process that died
  mid-merge is swept by a later belay process: only belay's own file
  names, only for a process that is gone, and only after 10 minutes
- a task branch named as another spelling of an existing branch (Main for
  main) is refused; on Windows it could move your branch
- many smaller fixes to waits, wakes, restarts, leases and messages, found
  in trial runs. belay's own tests that failed only under load were fixed,
  not excluded

Measured
- the same 10 tickets of a small command-line product, run in parallel by
  0.3.1 twice: about 1 h each (59 and 64 min) against about 5 h done one
  ticket at a time on a 0.3.0-era build, at about 35 to 45% lower cost
  ($18.68 and $16.20 against $28.31). Both runs met the pre-registered
  quality bar: hidden regression tests passed at 0.914 and 0.919 against
  the sequential run's 0.928 (the bar allowed 0.05 less), and 5 of 9
  scored tickets passed all their own tests, as in the sequential run

Known limits
- four 0.3.1 fixes are covered by tests but not yet exercised in a live
  run: the fix-round notice, the refusal of a hand-back missing required
  fields, the kill-by-name guard and the pre-close tree notice
- belay does not sandbox workers. A worker acts with your permissions, and
  a program it runs can write anywhere you can. In one trial run a
  reviewer ran the product under test with an empty home setting, and the
  product wrote into the real user's configuration folder (the reviewer
  noticed and restored it)
- merges into your own branches have no approval step yet
- the kill-by-name guard matches command text; a command assembled at run
  time can slip past it
- a resumed Codex reviewer loses its scratch folder as a writable root
- the orchestrator's restraint (plan and delegate, not do the work) is a
  prompt rule; it has a shell

## 0.3.0

Notes: short facts a worker hands back at the end of a task, kept in the
project's memory and found by later workers. Experimental, and on by default
once a memory project is named. They work end to end in one 40-task build on
real Claude Code; nothing here claims they make workers better.

Upgrade warning (from 0.2.0)
- with notes on, project memory works only as notes: a memory_store into the
  project by a worker or the orchestrator is written as a note and must carry
  a note's fields, and the orchestrator's run outcomes go to
  summary/<project>. Rows already in the project that are not notes are no
  longer shown to workers or the orchestrator; the belay memory commands
  still show them
- project_writes together with notes is refused: a 0.2.0 config that sets
  project_writes and a project fails until it also sets "notes": false
- a note reported wrong is left out of workers' reads until it is settled
  (memory.held_visibility: withhold, the default; warn keeps it visible with
  its warning)
- if your config file or run spec already sets memory.project, notes are now
  on for those runs: workers are asked for notes at the end of each task, and
  a run whose notes need checking ends with a small Haiku scrub (at most $0.10
  and 300 s). Set "notes": false in the memory block (or run
  belay settings memory.notes false) to keep 0.2.0's behaviour
- with no project set, belay run, status, doctor, settings and the panel show
  a notice that memory notes are off for this project; memory.notes false
  silences it
- on_embedder_failure now takes required (the default), keyword or off; the
  0.2.0 values stop and continue are still accepted as required and keyword.
  A failed embedder pauses the run, as 0.2.0's stop did; new is that a
  worker's memory search inside the run fails instead of falling back to
  keyword search
- keyword search matches any of the query's terms (0.2.0 required every
  term) and ranks by relevance; hybrid search and the index also drop common
  English stopwords and terms found in half the rows or more, so the same
  query can return more rows, in a different order
- belay's write commands are refused inside a worker's environment, so a
  script a worker runs can no longer call, for example, belay memory verify
- every write to a run that has ended is refused
- copy the orchestrator prompt template again: both changed (workers are
  spawned with an agent_type, and the prompts cover notes). An old copy still
  runs, but its workers get no per-type defaults
- commands that need the operator's authority (writes, run control,
  operator-only reads) take about 1 s longer, once per connection, while
  belay checks the calling process
- the store keeps schema version 2; the first 0.3.0 run adds columns in place.
  Going back to 0.2.0 on the same store is not tested: back up .belay\ first

Added, on by default once memory.project is set
- notes: at the end of a task a worker hands back up to 10 notes (a
  one-line claim, the situation that would run into it, how it knows, and the
  evidence it saw); belay stores each with the worker, task, run and changed
  files, and later workers find them with memory search
- duplicate handling at write: a note close to an existing one is held until
  the worker says whether it is new, a repeat, a replacement or a refinement
- review of notes by the task's own reviewer, whose verdicts (confirmed,
  refuted, unsupported) must quote what it checked; only a cited review
  verdict makes a note verified
- reports: a worker that finds a note wrong reports it on hand-back, and the
  note is held at once for the archive review. A report that names a
  replacement holds it as superseded by that note only when the replacement
  passes the similarity check (a shared path or subject, or a stored
  similarity of at least 0.8); otherwise the note is held as wrong, and the
  result records that the superseded hold was refused. The task reviewer's
  verdict on a report is recorded on the hold as advice. A task reviewer's
  cited refuted verdict on a note is a report too, and leaves the note's
  status as it was
- belay memory report <note-id> --reason <text> [--replaced-by <note-id>]:
  the operator reports a note wrong, and it is held exactly as a worker's
  report holds it, --replaced-by included. A reporter's repeat replaces its
  earlier report. Refused inside a worker
- the orchestrator's memory_report tool, listed only when notes are on, so
  you can ask the orchestrator to dispute a note. In a notes run the
  orchestrator has no memory_verify (the adapter refuses it); it disputes a
  note with memory_report
- held visibility (memory.held_visibility): withhold, the default, leaves a
  reported note out of workers' index and search until the archive review or
  the operator settles it, while the orchestrator still sees it with its
  warning; warn keeps it visible to workers with its warning
- a breaker on reports (memory.held_breaker_count, default 5, and
  memory.held_breaker_share, default 0.2): once a run's reports have held
  more notes than the smaller of the count and the share of the project's
  live notes, the share part never below 3, its further reports still hold
  but do not withhold, and the panel flags the run
- the panel's held line shows how long the oldest held note has waited. Notes
  that await you are a compact list under it (up to 5 rows, then
  "+N more · belay memory held --awaiting"); a row opens to its full title
  and reason. Archive, release and reoffer are settled inside the pane: a
  reason field, then a confirm line, and only the confirm runs belay memory
  held settle. A settled note shows its outcome at once and cannot be settled
  twice from the panel. The panel's section headings and colours follow the
  Claude Code theme
- the archive review (belay memory review, or the panel's review button,
  never at run close unless archive_review_auto is set; Opus 5.5, capped at
  $2 per review): it archives a held note only on its own cites that show it
  wrong, releases it only as a cited verify that shows it right, or leaves it
  held as undecided for you
- belay memory held lists held notes (--awaiting for those waiting on you);
  belay memory held settle <note> --archive|--release|--reoffer --reason
  settles one by hand. A released note's reports are settled; the note is not
  verified. --if-awaiting makes the settle a check-and-set: it is refused,
  with nothing written, unless the note still awaits you; the panel always
  passes it
- the held count by ground (reported wrong, duplicate, superseded, ...) and
  how many await you, in belay status, belay notices and the panel
- the run-close scrub: Haiku 5.5 checks how the run's notes relate to the
  stored ones (repeats, replaces, refines), only when the run has notes to
  check, capped at $0.10 and 300 s. It only proposes (scrub_action: propose);
  nothing is archived or merged without you (belay memory proposals)
- operator commands for notes: memory proposals, restore, resolve, promote
  (a note nominated for CLAUDE.md, on your approval only), archive purge
  (archived notes only, with --confirm), embed; memory scrub and memory
  review by hand

Added
- in an interactive run the panel's orchestrator row shows context tokens, an
  estimated cost (shown as ≈$, at API rates, estimated from Claude Code's
  session transcript) and the prompt-cache timer. /clear starts a new
  transcript, which belay does not follow, so the figures stay those of the
  session belay launched
- the panel's review button during a live run acts for that run when it is the
  only run with notes on (see the known limit below)
- belay settings writes memory lever defaults and per-agent-type model and
  effort defaults (agents.<type>.model, effort, codex_model) to the config
  file; a run spec's own values win. The shipped orchestrator prompts spawn
  each worker with an agent_type: with no model given, coders and testers run
  Sonnet 5.5, reviewers and researchers Opus 5.5 at effort high
- belay resume <run> --embedder keyword|off: go on with a run paused by an
  embedder failure, ranking by keywords only or with memory off; the choice
  is also written to the config file as memory.on_embedder_failure, so later
  runs inherit it
- caller identity bound to the process: the store owner checks which process
  is calling instead of believing the role a request names. A worker's shell
  and the processes it starts can no longer act as the operator, nor can other
  stores' workers, the orphans of workers that exited, or a failed start's
  leftover key; an unreadable register refuses. The CLI refuses write
  commands inside a worker's environment
- a task holds its files only while its run is live, so a task left
  unfinished by a crashed run no longer blocks later runs (E_FILES_OVERLAP)

Removed
- the per-task note-review job of pre-release builds. Its keys note_review
  (true), note_review_model and note_review_cost_cap_usd are refused with a
  message that says why, never ignored; note_review: false is accepted and
  does nothing

Fixed
- belay run removes its previous launch marker before it starts, so a marker
  left by an earlier launch of the same run can no longer answer for the new
  one
- two processes racing to take over a stale store lock could both win; a
  takeover now claims the specific stale lock it judged, by token, and only
  one process can claim it. Found by CI on a slow hosted runner
- the store owner announces that it is listening in a new file that no reader
  can hold open; a start that cannot announce it fails cleanly instead of
  running unreachable
- a worker whose turn ended just after a stop began was briefly marked running
  again before it stopped. The 0.2.0 notes described this as "two stops of the
  same worker can both run"; the stops were always merged into one
- a restarted worker whose first turn ended very quickly was reported as
  timed out, after a wait of the whole first-turn timeout; restart now
  reports the turn that already ended
- about a second after a resume, a resumed worker was marked paused again
  while it ran, and messages to it were refused; a worker restarted after a
  stop was marked stopped the same way. A relaunch now clears how the last
  process ended
- process snapshots hold under load, so kills, parks and restarts no longer
  fail on a busy machine
- a run closes an orchestrator adapter that attaches after the run ended, and
  stays closed
- every write of a run that has ended is refused
- tests no longer read old code from git history, assume Claude Code is
  installed, or rely on fixed sleeps, so the suite passes in any clone and on
  slow machines; Windows CI runs it on every push to main and every pull
  request
- task.evaluate now refuses a task whose dependency is not done
  (E_DEPENDENCY_OPEN, the same rule task.assign applies, a refuted review
  included) before it runs any command. Before, a task whose checks passed
  became done with a dependency still open, and that opened the gate of its
  own dependents
- task.evaluate now refuses a task that is already done (E_TASK_DONE) and
  writes nothing. Before, a later run wrote its results over a done task, so
  a failing re-run erased the passing evidence while the task stayed done
- a worker's `allowed_tools` now narrows its built-in tools to the ones it
  names (plus its belay tools). Before, it only pre-approved them, so every
  worker had Read, Edit, Write, Glob, Grep and Bash whatever it was given. A
  name that is not one of those six or an `mcp__` tool (web tools among
  them) is refused, the narrowing survives a restart, a resume and an adopt,
  and the orchestrator can no longer pass `tools`, `sandbox` or
  `max_budget_usd` to a spawn
- worker ids and run ids must now be safe path names: letters, digits, `.`,
  `_` and `-`, starting with a letter or digit, at most 64 characters (run
  ids at most 40), no `..`, no trailing dot and no Windows device name. A
  spawn also refuses an id that already belongs to another worker,
  case-insensitively. Before, a worker id with `../` could make a spawn write
  outside the data folder. **If a run spec names a `run_id` longer than 40
  characters, or with other characters, shorten it.**

Measured
- one 40-task build of a small command-line product, driven through belay on
  real Claude Code 2.1.293 by a pre-release 0.3.0 build (before the report
  flow below changed; that flow was then checked with its own real smoke
  run), with the 0.3.0 defaults and a project set, one task per run in
  sequence (parallel tasks in one run are not measured yet): every
  task landed and every run ended normally; $103.79 in all, $6.57 of it
  attempts voided by a bug in the test driver, none caused by belay. 101 notes
  were written, 72 were returned by memory search to a worker other than the
  writer, 30 were verified (29 by a task's reviewer, 1 by the archive
  review); the six run-close scrubs
  cost $0.012 together. There was no notes-off line, so this says nothing
  about whether notes help
- one paired run, 8 pairs of Sonnet 5.5 sessions on a fresh empty store:
  notes added 2,014 bytes to the first message and about 1,550 input tokens
  to the first request; worker cost +$0.0187 per session (standard error
  $0.0071, 7 of 8 pairs higher). One small run, not a release-wide cost
- the report flow as released, in its own smoke run on real Claude Code: a report held the note at once, the
  reviewer's verdict went on the hold, and the archive review archived the
  note on its own cites ($0.96 for the whole check)

Not shown
- that notes make workers succeed more often or cost less
- that review catches wrong notes
- that a note is found among thousands of others

Known limits
- a review run for a live run: closing that run stops the review's child. The
  panel's review button acts for the live run when it is the only one with
  notes on, and the panel shows a warning saying so. The held notes stay held,
  and the review can be run again once the run has ended
- the panel's cost for an interactive orchestrator is an estimate at API rates
  from Claude Code's session transcript; /clear starts a new transcript that
  belay does not follow, so after a /clear the figures stay those of the
  session belay launched
- `task_evaluate`'s file-scope check diffs from the merge-base with `main` by
  default. A worker that commits straight onto `main` leaves that range empty,
  and the check then passes with nothing to check (its detail says
  `empty_range: true`). Give workers their own branch, or pass `base`
- stopping a worker that exited long ago: some paths still read its
  recorded pid as alive, so after Windows reuses that pid, a stop can move
  the dead row back to stopping. Don't stop a worker that already shows dead.
  To be fixed in 0.3.1
- a read over the shared store client that misses its 300 ms bound closes
  the client, so writes still in flight on it fail with "outcome unknown"
  (E_OWNER_LOST, may have committed) although the owner then commits them.
  Parallel tool calls make this more likely. Re-read before retrying. To be
  fixed in 0.3.1
- a worker that dies within about a second of `worker_spawn` returning gets
  no death wake; check it with a short `worker_wait`. To be fixed in 0.3.1
- control pipes: a worker adapter's control pipe still believes the role it
  is sent (tickets for it are not built), so a same-user process, a worker's
  own child among them, can stop, pause, restart or message the workers of
  its run. To be fixed in 0.3.x
- notes written by reviewers are never judged: nothing reviews a review
  task, so its notes stay unverified unless reported wrong. In the 40-task
  build, 57 of the 61 notes left unverified were reviewers'
- withheld notes wait on the manual archive review: a reported note, correct
  or not, stays hidden from workers until you run belay memory review or
  settle it (unless archive_review_auto is set)
- the breaker is per run (a hand-back carries at most 20 reports): many runs
  that each report a few notes are not limited; the held count shows them
- the orchestrator's notes have no task reviewer; only a report brings them
  to the archive review
- a reviewer spawned without its task and given it later with task_assign
  is shown no notes to judge, so the reviewed work's notes stay unverified
- the operator is whoever runs belay's command line as this user, so a
  hostile process of the same user can settle or restore a held note
- belay memory held shows each report's latest reason: a reporter's repeat
  replaces its earlier report, so the earlier text is not kept
- operator commands are refused from a shell belay cannot trace to the
  operator's own process (for example a detached launcher whose parent has
  exited, or a shell another program spawned); run them from your own
  terminal
- notes do not go stale when the code changes; a verified note stays
  verified
- the first-message index stays off by default (first_message_index), so
  workers meet notes only when they search
- identity: a race in the process snapshot's chronology can let a detached
  helper a worker left running be taken for the operator (it needs a
  deliberately hostile same-user worker, which could also open the store
  file directly); and if a spawned worker's record cannot be written after
  its retries while the process snapshot is also unreadable, teardown may end
  only the parent and an unregistered helper can survive
- a parked worker of an ended run that is adopted or resumed after another
  run took overlapping files can launch without its file hold re-established;
  normal assignment refuses the overlap
- two narrow races: a task reviewer's captured note brief can be overwritten
  by a second reviewer's if the first capture stalls while you release its
  lease; and if a replaced worker's record of the notes it carried fails
  three writes and another process then adopts the worker, a note it never
  saw can be left out at its next resume
- in a run, a failed embedder pauses the run and memory search fails instead
  of falling back to keyword search (on_embedder_failure: required); the CLI
  search still falls back and says so
- the run-spec keys native_memory and handback_question exist for belay's
  own evaluations and are not supported; native_memory takes an absolute
  folder path and turns Claude Code's own auto memory back on for workers
- Windows only

## 0.2.0

Memory: truthful hybrid search, row status, redaction and safe framing on by
default; capture, summaries and a first-message index behind run levers. With
no "memory" block in the run spec, a run behaves as in 0.1.0, apart from the
store upgrade below.

Upgrade note
- the first 0.2.0 run upgrades an existing store to schema version 2; belay
  0.1.0 cannot open an upgraded store. Back up .belay\ first.

Added, on by default
- hybrid search (keyword and semantic fused) as the default memory search
  mode; --mode keyword and --mode semantic remain
- search results report modes_run, modes_failed and absence_established, with
  a warning when a mode failed or an empty result proves nothing; with no
  embedder a search answers from keyword search and says so
- keyword index (SQLite FTS5, trigram); a query with no term of 3+ characters
  fails by name instead of returning nothing
- row status (unverified, verified, refuted) with receipts; commit receipts
  are checked in git when the worktree is known; memory_verify tool for the
  orchestrator
- provenance columns: run, task, turn and source on each row
- redaction of secrets and <private> spans when a row is written; project
  copies are always redacted
- memory framed as data: BEGIN/END MEMORY around every injected block, row
  text kept off column 0, workers confined to their run and project, bounded
  writes
- index view, filters, timeline and fetch-many in memory_search,
  memory_retrieve and the new memory_timeline
- CLI: memory list, show, timeline, verify, export (live rows, --all),
  import (named namespaces only, rows typed "imported"); usage; memory search
  gains --mode, --index and filters; doctor checks the keyword index

Added, off by default (run spec "memory" block)
- capture from the worker event stream, mechanical per-turn observations,
  mechanical per-task summaries
- project namespace that outlives a run, with verified rows copied into it
- per-turn cost ledger
- first-message index ranked by relevance to the task, a resume built from the
  worker's own stream, a wrap-up per task and per run
- a read-only knowledge agent

Fixed
- memory search no longer slows quadratically with namespace size (a 10,000-row
  namespace went from minutes to about 100 ms)

Measured
- hybrid search over real memory rows: +0.023 mean reciprocal rank over
  semantic-only, interval -0.004 to +0.053 (not confirmed); clear gains on
  path and identifier queries
- with the right row in its first-message index, a worker avoided a hidden
  trap in 24 of 24 runs; with no memory or with placebo rows, in 0 of 24.
  Rows were hand-written; capture and retrieval at scale are not yet measured

Known limits
- redaction is pattern matching; raw stream logs are not redacted
- summaries are mechanical; a model-written summariser is not built
- copy-based reads slow down on very large stores (tens of thousands of rows)
- on a slow, heavily loaded machine (seen on a hosted CI runner), two processes
  racing to take over a stale store lock can both succeed, and two stops of the
  same worker can both run; a fix is in progress. Neither has been seen on a
  developer machine
- Windows only

## 0.1.0

First public release: the orchestration harness (workers as owned processes, leases, checkpoints, death detection, run pause, permission rows, receipts) with a semantic memory store.
