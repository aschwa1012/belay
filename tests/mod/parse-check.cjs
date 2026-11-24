'use strict';
// A parse check for every source file under src/mod, with no dependency (package.json has none and keeps none).
//
//   .ts .mts .cts .d.ts .mjs .js .cjs   Node's own parser (module.stripTypeScriptTypes, mode 'transform'). Real syntax errors only.
//                                       A declaration file gets `declare` put on its top-level declarations first.
//   .json                               JSON.parse.
//   .tsx .jsx                           Node's TypeScript parser does not accept JSX, and no TypeScript, Babel, acorn or esbuild is
//                                       installed (the optional embedder does not bring one). So `reduceJsx` below reads the file as a
//                                       small scanner, replaces every JSX element with an array expression of its attribute and child
//                                       expressions (newlines kept, so line numbers hold), and hands the result to the same Node parser.
//
// What the TSX check catches: every syntax error in the TypeScript and JavaScript parts (including inside `{...}` of JSX, where the
// expressions are parsed for real); an element that is never closed, a closing tag that does not match its opener, a malformed tag or
// attribute (name, `=`, value), an unterminated string, template, comment or `{`, and a stray `}` or `)` left over.
// What it cannot catch: a JSX element's own rules that the scanner does not enforce (an unescaped angle bracket or `}` in text, an
// invalid entity, duplicate attributes, a namespace or member name TypeScript would refuse, adjacent root elements); TYPE errors of
// any kind (nothing here type-checks); and it misreads a rare TSX shape: a function type written `x = <T>() => T`, or a regular
// expression literal the heuristic takes for division. Such a file fails with a position, which is the safe direction. The position
// is the line (exact) and column (exact for the scanner's errors, approximate for Node's, which counts the reduced text).
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { isEngineFile } = require('../../src/run/plugin-copy.cjs');

const NL_RE = /\r?\n/;
const VALUE_WORDS = new Set(['this', 'super', 'null', 'true', 'false', 'undefined']);
const OPERATOR_WORDS = new Set(['return', 'typeof', 'case', 'default', 'else', 'yield', 'await', 'in', 'of', 'void', 'delete', 'new', 'throw', 'instanceof', 'do']);
const isIdStart = (c) => /[A-Za-z_$]/.test(c || '');
const isIdPart = (c) => /[A-Za-z0-9_$]/.test(c || '');

class ScanError extends Error {
  constructor(msg, src, pos) {
    const upto = src.slice(0, pos);
    const line = upto.split('\n').length;
    const col = pos - upto.lastIndexOf('\n');
    super(`${msg} at ${line}:${col}`);
    this.line = line; this.col = col; this.name = 'SyntaxError';
  }
}

function reduceJsx(src) {
  let i = 0;
  const n = src.length;
  const GT = '>';
  const fail = (m, p = i) => { throw new ScanError(m, src, p); };
  const nl = (s) => s.replace(/[^\n]/g, ''); // the newlines of dropped text, so lines stay where they were

  // Code until the end of input (depth 0) or the `}` that closes a container opened by the caller. Returns the reduced code.
  function code(inBraces, openAt) {
    let out = '';
    let prevValue = false; // the last significant token ends a value, so a following `<` is a comparison or a type bracket
    let depth = 0;
    while (i < n) {
      const c = src[i];
      const d = src[i + 1];
      if (c === '/' && d === '/') { const e = src.indexOf('\n', i); const j = e < 0 ? n : e; out += src.slice(i, j); i = j; continue; }
      if (c === '/' && d === '*') {
        const e = src.indexOf('*/', i + 2);
        if (e < 0) fail('Unterminated comment');
        out += src.slice(i, e + 2); i = e + 2; continue;
      }
      if (c === '"' || c === "'") {
        let j = i + 1;
        while (j < n && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
        if (src[j] !== c) fail('Unterminated string literal');
        out += src.slice(i, j + 1); i = j + 1; prevValue = true; continue;
      }
      if (c === '`') { out += template(); prevValue = true; continue; }
      if (c === '/') {
        if (prevValue) { out += c; i++; prevValue = false; continue; }
        let j = i + 1; let cls = false; // a regular expression literal
        while (j < n && src[j] !== '\n' && (cls || src[j] !== '/')) { if (src[j] === '\\') j++; else if (src[j] === '[') cls = true; else if (src[j] === ']') cls = false; j++; }
        if (src[j] !== '/') fail('Unterminated regular expression literal');
        j++; while (isIdPart(src[j])) j++;
        out += src.slice(i, j); i = j; prevValue = true; continue;
      }
      if (c === '{') { depth++; out += c; i++; prevValue = false; continue; }
      if (c === '}') {
        if (depth === 0) {
          if (!inBraces) fail("Unexpected '}'");
          return out;
        }
        depth--; out += c; i++; prevValue = true; continue;
      }
      if (c === '<' && !prevValue && (isIdStart(d) || d === GT)) {
        const g = /^<\s*[A-Za-z_$][\w$]*\s*(,|=|extends\b)/.exec(src.slice(i, i + 200)); // `<T,>`, `<T = X>` and `<T extends X>` are generics, not JSX
        if (!g) { out += element(); prevValue = true; continue; }
      }
      if (isIdStart(c)) {
        let j = i + 1; while (isIdPart(src[j])) j++;
        const w = src.slice(i, j);
        out += w; i = j; prevValue = !OPERATOR_WORDS.has(w); if (VALUE_WORDS.has(w)) prevValue = true; continue;
      }
      if (/[0-9]/.test(c)) { let j = i + 1; while (/[\w.]/.test(src[j] || '')) j++; out += src.slice(i, j); i = j; prevValue = true; continue; }
      if (c === ')' || c === ']') { out += c; i++; prevValue = true; continue; }
      out += c; i++;
      if (!/\s/.test(c)) prevValue = false;
    }
    if (inBraces) fail("Unterminated '{'", openAt);
    return out;
  }

  function template() {
    const start = i;
    let out = '`'; i++;
    while (i < n && src[i] !== '`') {
      if (src[i] === '\\') { out += src.slice(i, i + 2); i += 2; continue; }
      if (src[i] === '$' && src[i + 1] === '{') {
        const at = i; out += '${'; i += 2;
        out += code(true, at);
        out += '}'; i++; continue;
      }
      out += src[i++];
    }
    if (src[i] !== '`') fail('Unterminated template literal', start);
    i++;
    return out + '`';
  }

  const skipWs = () => { let s = ''; while (i < n && /\s/.test(src[i])) s += src[i++]; return s; };
  const tagName = () => {
    const m = /^[A-Za-z_$][\w$-]*(?:[.:][A-Za-z_$][\w$-]*)*/.exec(src.slice(i, i + 200));
    if (!m) return '';
    i += m[0].length; return m[0];
  };
  // `{ ... }` in JSX: the reduced expression, or whitespace and comments only for an empty one
  const container = () => {
    const at = i; i++;
    const e = code(true, at);
    i++; // the closing brace
    return e;
  };
  const blank = (e) => !e.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '').trim();

  // An element or fragment, at `<`. Returns an array expression holding every attribute and child expression.
  function element() {
    const at = i; i++;
    let pad = skipWs();
    const name = tagName();
    if (!name && src[i] !== GT) fail('Expected a tag name', i);
    const parts = [];
    const push = (s) => { parts.push(pad + s); pad = ''; }; // the dropped newlines ride on the next part, so lines stay where they were
    let selfClosed = false;
    if (name) {
      for (;;) {
        pad += skipWs();
        if (i >= n) fail('Unterminated JSX tag', at);
        if (src[i] === '/' && src[i + 1] === GT) { i += 2; selfClosed = true; break; }
        if (src[i] === GT) { i++; break; }
        if (src[i] === '{') { // spread
          const e = container();
          if (!/^\s*\.\.\./.test(e)) fail('Expected a spread attribute', i);
          push('...(' + e.replace(/^\s*\.\.\./, '') + ')'); continue;
        }
        const a = tagName();
        if (!a) fail('Unexpected token in a JSX tag', i);
        pad += skipWs();
        if (src[i] === '=') {
          i++; pad += skipWs();
          const q = src[i];
          if (q === '"' || q === "'") {
            const e = src.indexOf(q, i + 1);
            if (e < 0) fail('Unterminated string literal', i);
            pad += nl(src.slice(i, e)); i = e + 1;
          } else if (q === '{') {
            const e = container();
            if (blank(e)) fail('JSX attribute expression is empty', i);
            push('(' + e + ')');
          } else if (q === '<') push(element());
          else fail('Expected an attribute value', i);
        }
      }
    } else i++; // fragment
    if (!selfClosed) {
      for (;;) {
        if (i >= n) fail(`JSX element '${name || 'fragment'}' has no closing tag`, at);
        if (src[i] === '{') { const e = container(); if (!blank(e)) push('(' + e + ')'); else pad += e; continue; }
        if (src[i] === '<') {
          if (src[i + 1] === '/') {
            const close = i; i += 2; skipWs();
            const cn = tagName(); skipWs();
            if (src[i] !== GT) fail('Expected a closing angle bracket to end the closing tag', i);
            i++;
            if (cn !== name) fail(name ? `Expected a closing tag for '${name}', found '${cn}'` : `Expected a closing fragment, found '${cn}'`, close);
            break;
          }
          push(element()); continue;
        }
        let j = i; while (j < n && src[j] !== '<' && src[j] !== '{') j++;
        pad += nl(src.slice(i, j)); i = j;
      }
    }
    return '[' + parts.join(',') + pad + ']';
  }

  return code(false, 0);
}

// Returns null when the file parses, else an Error whose message names the file, line and column.
function checkSource(file, text) {
  const ext = path.extname(file).toLowerCase();
  const base = path.basename(file);
  try {
    if (ext === '.json') {
      try { JSON.parse(text); return null; } catch (e) {
        const m = /position (\d+)/.exec(e.message);
        const up = m ? text.slice(0, +m[1]) : '';
        return new Error(`${base}: ${e.message}` + (m ? ` at ${up.split('\n').length}:${+m[1] - up.lastIndexOf('\n')}` : ''));
      }
    }
    let body = text;
    if (/^#!/.test(body)) body = '//' + body.slice(2);
    // a declaration file may declare a value without `declare` or a body; `declare` on a top-level line makes that parse, lines unchanged
    if (/\.d\.[mc]?ts$/i.test(base)) body = body.replace(/^(export\s+)?(const|let|var|function|class|enum|namespace)\b/gm, '$1declare $2');
    if (ext === '.tsx' || ext === '.jsx') body = reduceJsx(body);
    else if (!/^\.(ts|mts|cts|mjs|js|cjs)$/.test(ext)) return new Error(`${base}: no parser for ${ext || 'a file without an extension'}`);
    Module.stripTypeScriptTypes(body, { mode: 'transform', sourceUrl: base });
    return null;
  } catch (e) {
    if (e instanceof ScanError) return new Error(`${base}: ${e.message}`);
    const where = /^\S*?:(\d+)\n(?:[^\n]*\n)*?([ \t]*)\^/m.exec(String(e.stack));
    // an error at the end of the file has no excerpt: it is reported at the last line
    const lines = text.split(NL_RE);
    const pos = where ? ` at ${where[1]}:${where[2].length + 1}` : ` at ${lines.length}:${lines[lines.length - 1].length + 1} (end of file)`;
    return new Error(`${base}: ${String(e.message).split('\n')[0]}${pos}`);
  }
}

// A bounded walk of one folder: depth and entry limits, no node_modules, no links followed. Returns absolute paths.
// It skips what Claude Code writes into a plugin directory it loads (tsconfig.json, .claude-plugin/types/**), the same set the plugin copy ignores,
// so a clone whose plugin was loaded from src/mod still passes. Any other file with no parser (a README, a dotfile) fails: add its parser or move it.
function walk(root, { maxDepth = 8, maxEntries = 2000 } = {}) {
  const found = [];
  let seen = 0;
  (function go(dir, depth) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (++seen > maxEntries) throw new Error(`walk of ${root} passed ${maxEntries} entries`);
      const p = path.join(dir, ent.name);
      if (isEngineFile(path.relative(root, p).split(path.sep).join('/'))) continue;
      if (ent.isDirectory()) { if (ent.name !== 'node_modules' && depth < maxDepth) go(p, depth + 1); } else if (ent.isFile()) found.push(p);
    }
  })(root, 0);
  return found;
}

module.exports = { reduceJsx, checkSource, walk };
