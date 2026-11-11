'use strict';
// cmd-prompt.cjs — `belay prompt [--interactive|--headless] [--out <file> [--force]]` prints belay's shipped orchestrator template for a
// mode, so a person who wants to edit it has it without digging in the install folder. Printing reads one file shipped with belay and
// starts no process and creates no file (mode R). `--out <file>` writes the template to that file itself, as UTF-8: a shell redirect
// is not safe on Windows (stock PowerShell 5.1 writes UTF-16). It refuses to overwrite a file unless `--force`, and it is the one form
// of this command that writes (a worker may not run it). The text is the template as shipped, markers and {{placeholders}} included,
// which is what a copy a run reads as `prompt_file` needs.

const fs = require('node:fs');
const path = require('node:path');

const USAGE = 'usage: belay prompt [--interactive | --headless] [--out <file> [--force]] [--json]\n  print the orchestrator template belay ships for that mode (default headless, as `belay run` is);\n  --out writes it to a file as UTF-8 and refuses to overwrite one unless --force\n';

function parse(argv) {
  const o = { mode: null, out: null, force: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--interactive' || a === '--headless') {
      const m = a.slice(2);
      if (o.mode && o.mode !== m) return { error: '--interactive and --headless cannot be used together' };
      o.mode = m;
    } else if (a === '--force') o.force = true;
    else if (a === '--out') {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('-')) return { error: '--out needs a file name' };
      o.out = v; i += 1;
    } else return { error: `unknown argument ${a}` };
  }
  if (o.force && !o.out) return { error: '--force goes with --out' };
  return o;
}

async function run(ctx) {
  const o = parse(ctx.argv);
  if (o.error) return { code: 2, text: `belay prompt: ${o.error}\n\n${USAGE}`, json: { error: o.error } };
  const mode = o.mode || 'headless';
  const t = require('./run-brief.cjs').shippedTemplate(mode);
  if (!o.out) return { code: 0, text: t.text, json: { mode, file: t.file, bytes: Buffer.byteLength(t.text), text: t.text } };
  const target = path.resolve(ctx.cwd, o.out).split(path.sep).join('/');
  try {
    fs.writeFileSync(target, t.text, { encoding: 'utf8', flag: o.force ? 'w' : 'wx' });
  } catch (e) {
    let isDir = false;
    try { isDir = fs.statSync(target).isDirectory(); } catch { /* not there */ }
    const message = isDir ? `${target} is a folder: give a file name, for example ${target}/prompt.md` : e.code === 'EEXIST'
      ? `${target} already exists and was not touched; choose another name, or add --force to replace it`
      : `could not write ${target}: ${e.message}`;
    return { code: 1, text: `belay prompt: ${message}\n`, json: { error: message, written: false, path: target } };
  }
  const bytes = fs.statSync(target).size;
  return { code: 0, text: `wrote ${target} (${bytes} bytes, UTF-8): belay's ${mode} template; name it as "prompt_file" in a spec to run on your copy\n`, json: { mode, path: target, bytes, written: true } };
}

module.exports = { run };
