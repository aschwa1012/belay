'use strict';
// run-brief.cjs — a spec's brief_file: belay renders its own shipped template for the run's mode and appends the operator's
// brief under a heading, so an upgrade refreshes the prompt with no operator action. The template gets the lever
// substitution; the brief is appended after it and passes through as written.

const fs = require('node:fs');
const path = require('node:path');

const TEMPLATE = { headless: 'orchestrator.md', interactive: 'orchestrator-interactive.md' };
const PROMPTS_DIR = path.join(__dirname, '..', 'run', 'prompts');
const HEADING = '## Your brief';

// The folder of the shipped known-limits.md in the running install, forward slashes: the orchestrator's prompt points at it
// (`{{docs_dir}}`). The package lists the file in package.json "files", beside src/ in a clone, a linked install and the installed
// package alike; the folder is read from that entry so no path to it is written here (the export check treats one as a reach outside the tree).
function docsDir() {
  const root = path.join(__dirname, '..', '..');
  const entry = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).files.find((f) => /(^|\/)known-limits\.md$/.test(f));
  return path.dirname(path.join(root, entry)).split(path.sep).join('/');
}

// { file, text } of belay's template for the mode.
function shippedTemplate(mode) {
  const file = path.join(PROMPTS_DIR, TEMPLATE[mode] || TEMPLATE.headless).split(path.sep).join('/');
  return { file, text: fs.readFileSync(file, 'utf8') };
}

// The prompt text: the (substituted) template, then the brief.
function appendBrief(templateText, briefText) {
  return `${String(templateText).replace(/\s+$/, '')}\n\n${HEADING}\n\n${String(briefText).replace(/^\s+|\s+$/g, '')}\n`;
}

module.exports = { shippedTemplate, appendBrief, docsDir, HEADING, TEMPLATE };
