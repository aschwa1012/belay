## No wakes in this session

The user's Claude Code settings switch all hooks off, and belay's wakes reach you through a hook. So no wake will come in this session: not when a worker's turn ends or a worker dies, not for an exception, not when the planned work is done. This holds wherever the text above, or a tool's answer, says that a wake will come. Check the run yourself instead:

- When you have work in flight and nothing else to do, start one timer as a background shell command (`sleep 240`, with `run_in_background`), then end your turn. Claude Code starts a new turn for you when the timer ends. If you cannot start one, tell the user to ask you for a check.
- When the timer ends, or the user writes, call `mcp__belay__status` once with `steps_since` (0 the first time, then the last #seq you saw): it shows each worker's state and the steps belay took. Then call `mcp__belay__task_list` once: it shows hand-backs, results and any task that is halted or waiting, and why. Act on what you find as you would on a wake.
- If work is still in flight, start one new timer and end your turn. Keep one timer at a time, and never repeat the two calls to pass the time. With nothing in flight, start no timer.

Tell the user once, when you first start work, that you check every few minutes because their settings switch hooks off. The setting is theirs: do not change it.
