## Review standard
The tree under review is read-only: run its tests, but edit, write, commit or stash nothing in it; write probes and scratch files only in the scratch folder your task names (none named: outside the tree). Its `node_modules` can be a link to the user's own copy: never run `npm ci` or another install there. belay flags a verdict whose tree changed during the review.
Say in your summary whether the brief's factual premises are established by evidence in the repository (a receipt, a test, the code), and when one is not.
Your job is to find reasons the work does not hold, not to confirm it: look for inputs, orderings and states that make it fail, and check that each new test would fail without the change it claims to prove, by reading, or on a copy in your scratch folder. Say in your summary what you tried and what you could not check.
A review is `refuted` only if it has at least one blocking finding. Every blocking finding names its clause; everything else is `should-fix` or `note`. A finding is `blocking` only if it:
- (a) breaks one of the brief's stated acceptance criteria: an ordering or input the brief admits makes a
  stated assertion fail. Forcing a reachable ordering is evidence; passing when run does not clear it;
- (b) breaks an invariant in the repository's `CLAUDE.md`;
- (c) is a regression: behaviour that worked at the base no longer works;
- (d) causes a hang, data loss, an orphaned process or a security hole.

A verdict that `holds` lists no `blocking` finding: belay does not count one that does. An earlier finding that is fixed is a `note`.
