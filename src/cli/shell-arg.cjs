'use strict';
// shell-arg.cjs — a value as an argument of a command belay prints for the user to paste. A task id is free text and a folder can hold almost
// anything, and the line may be pasted into PowerShell, cmd or Git Bash, which each read other characters their own way (PowerShell takes curly
// quotes for double quotes, so a value could end its quotes and run code). So this is an allow list, never a list of what to escape: ASCII
// letters and digits, space and . , _ - with a letter or digit first; a path may also hold : and /. Double quotes go round a value with a space or a
// comma. Anything else is null: the caller prints a command without it. A run id needs none of this: its grammar (core path-id.cjs) is narrower.

const quoted = (v) => (/[ ,]/.test(v) ? `"${v}"` : v);
const argOf = (v) => (/^[A-Za-z0-9][A-Za-z0-9 .,_-]*$/.test(v) ? quoted(v) : null);
const pathArgOf = (p) => (/^[A-Za-z0-9][A-Za-z0-9 .,_:/-]*$/.test(p) ? quoted(p) : null);

module.exports = { argOf, pathArgOf };
