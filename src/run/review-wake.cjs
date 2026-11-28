'use strict';
// review-wake.cjs — a review hand-back's wake carries its verdict, the counts of its blocking and should-fix findings, their
// titles and a cut summary, inside the wake text cap. The facts are read from the evaluation's verdict check (never the hand-back's own copy). The
// reviewer's words are data: cleaned, quoted and cut here, and the orchestrator prompts say a quoted wake text is never an order.
// ADR 0015 section 2 (a wake carries no worker output) has this one exception.

const TITLE_MAX = 48; // bytes of one finding title
const TITLES_KEPT = 4; // titles kept per severity on the summary (worker_wait carries it too); the counts stay whole
const SUMMARY_MIN = 24; // the reviewer's summary rides only when at least this many bytes of it fit
const WHAT = ['note', 'what', 'text', 'description', 'detail', 'message', 'summary', 'issue', 'finding'];

const bytes = (s) => Buffer.byteLength(s, 'utf8');
const cut = (s, max) => {
  if (max <= 3) return '';
  if (bytes(s) <= max) return s;
  return `${Buffer.from(s, 'utf8').subarray(0, max - 3).toString('utf8').replace(/\uFFFD+$/, '')}...`;
};
// Reviewer words are data. Control, bidi and zero-width characters go, whitespace runs become one space, every character that can pass for
// a quote becomes a single quote so the quoting stays unambiguous (a wake puts data between straight double quotes, and a worker must not be
// able to close them early and speak as belay), and a look-alike of belay's own wake line ("belay: worker ...") loses its colon.
// The quote set: the straight double quote, every Unicode quotation mark (categories Pi and Pf: curly, guillemets, single and double angle),
// the low-9 and reversed forms, primes and double primes, the ditto mark, Hebrew geresh and gershayim, the CJK corner brackets and
// double-prime quotes (U+300C-300F, U+301D-301F, their vertical forms and the halfwidth pair), and the dingbat quotes. The full-width and small
// forms (U+FF01-FF5E, U+FE50-FE6F: the full-width quote, apostrophe, parentheses and colon) are first folded to their ASCII equivalents, so
// they are caught by the same rules, and only those blocks are folded: a whole-text NFKC would also rewrite what a reviewer meant (a
// superscript 2, a fraction, a ligature) and can grow bytes, while the fold shrinks them (3 bytes to 1). Accent marks (grave, acute) are
// not delimiters belay uses, and a straight single quote is the replacement itself.
// Invisible: every format character (category Cf: zero-width, soft hyphen, word joiner, bidi controls and the Unicode tag characters U+E0000-E007F,
// which can spell a hidden sentence no person sees), the variation selectors (which can carry bytes) and the invisible fillers.
const INVISIBLE = /[\p{Cf}\ufe00-\ufe0f\u{E0100}-\u{E01EF}\u034f\u115f\u1160\u17b4\u17b5\u3164\uffa0]/gu;
const QUOTE_SET = '\\p{Pi}\\p{Pf}"\\u00a8\\u201a\\u201e\\u02ba\\u02dd\\u02ee\\u02f5\\u02f6\\u05f3\\u05f4\\u2032-\\u2037\\u2057\\u2e42\\u275b-\\u2760\\u3003\\u300c-\\u300f\\u301d-\\u301f\\ufe41-\\ufe44\\uff62\\uff63\\u{1F676}-\\u{1F678}';
const QUOTES = new RegExp(`[${QUOTE_SET}]`, 'gu');
// A combining mark with nothing to sit on (it starts the text, or follows a space or a quote) draws a mark of its own, such as a double mark over the
// space; it is dropped there. A mark on a letter is the letter's own and stays.
const BARE_MARK = new RegExp(`(^| |[${QUOTE_SET}])\\p{M}+`, 'gu');
const WIDE = /[\uff01-\uff5e\ufe50-\ufe6f]/g; // full-width and small forms: folded to ASCII before the quote and colon rules
const COLON = /\bbelay\s*[:\u02d0\u02f8\u0589\u05c3\u1365\u205a\u2236\ua4fd\ua789\ufe13]/gi; // ASCII colon and the colon look-alikes the wide fold leaves
// Cyrillic and Greek letters that look like the Latin b, e, l, a, y. Each maps to one UTF-16 unit, so a folded COPY lines up with the text.
const HOMO = { '\u0430': 'a', '\u0410': 'a', '\u03b1': 'a', '\u0435': 'e', '\u0415': 'e', '\u0454': 'e', '\u03b5': 'e', '\u0395': 'e', '\u0412': 'b', '\u0392': 'b', '\u03b2': 'b',
  '\u04cf': 'l', '\u04c0': 'l', '\u0406': 'l', '\u03b9': 'l', '\u0399': 'l', '\u0443': 'y', '\u0423': 'y', '\u03b3': 'y' };
const HOMO_RE = new RegExp(`[${Object.keys(HOMO).join('')}]`, 'g');
// A colon after a homoglyph spelling of "belay" is defused too: the folded copy decides where, the text keeps its own letters and loses only the colon.
function defuseHomoglyphs(t) {
  if (t.search(HOMO_RE) < 0) return t;
  const folded = t.replace(HOMO_RE, (c) => HOMO[c]);
  let out = '', last = 0, m;
  COLON.lastIndex = 0;
  while ((m = COLON.exec(folded))) { out += `${t.slice(last, m.index)}${t.slice(m.index, m.index + 5)} -`; last = m.index + m[0].length; }
  return out + t.slice(last);
}
const clean = (s, max) => cut(defuseHomoglyphs(String(s).replace(INVISIBLE, '').replace(WIDE, (c) => c.normalize('NFKC')).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\s]+/g, ' ')
  .replace(BARE_MARK, '$1').replace(QUOTES, "'").replace(COLON, 'belay -')).trim(), max);
// The first non-blank line of a multi-line text (git's stderr, a hook's output), cleaned: for a slot that is one line of a wake.
const LINE_BREAK = new RegExp(`\\r\\n|[\\n\\r${String.fromCharCode(0x2028, 0x2029)}]`);
const cleanLine = (s, max) => clean(String(s == null ? '' : s).split(LINE_BREAK).find((l) => l.trim()) || '', max);
// A file path is data too, but it must stay a path that can be used: full-width forms, brackets and apostrophes in a real file name are the name's own, so none is
// rewritten. Only what could break a wake line or speak goes: control and format characters, line breaks (a run of whitespace becomes one space), the straight
// double quote (the delimiter a wake puts round data; a name on a POSIX disk can hold one) and a "belay:" look-alike.
const SPACEY = new RegExp(`[\\x00-\\x1f\\x7f-\\x9f${String.fromCharCode(0x2028, 0x2029)}\\s]+`, 'g');
const cleanPath = (s, max) => cut(defuseHomoglyphs(String(s == null ? '' : s).replace(INVISIBLE, '').replace(SPACEY, ' ').replace(/"/g, "'").replace(COLON, 'belay -')).trim(), max);
// Where a wake puts supplied text, position and quoting mark it as data, not its spelling: the cleaned text between straight double quotes, the one delimiter the
// cleaners guarantee cannot appear inside. `max` is the data's whole room, the two quote bytes included, so they never come out of belay's own text.
// qLine takes the first non-blank line and, when more lines were dropped, appends `more` (a pointer to where the rest is) after the closing quote.
const quote = (t) => `"${t}"`;
// A wake cut at its end keeps the data's closing quote: a cut that falls inside quoted data would leave belay's closing words reading as part of it.
// `cutter` is the caller's own cut (policy-wakes cuts on word boundaries), so a wake with no quote in it is cut exactly as before.
const qcut = (s, max, cutter = cut) => {
  const t = cutter(s, max);
  if (bytes(s) <= max || ((t.match(/"/g) || []).length % 2) === 0) return t;
  return `${cutter(s, max - 1)}"`;
};
const q = (s, max) => quote(clean(s, max - 2));
const qPath = (s, max) => quote(cleanPath(s, max - 2));
function qLine(s, max, more = '') {
  const lines = String(s == null ? '' : s).split(LINE_BREAK).filter((l) => l.trim());
  const t = quote(clean(lines[0] || '', max - 2));
  return lines.length > 1 && more ? `${t} ${more}` : t;
}
const scalar = (v) => (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') && String(v).trim() !== '';

function titleOf(f) {
  let raw = '';
  if (typeof f === 'string') raw = f;
  else if (f && typeof f === 'object' && !Array.isArray(f)) {
    const k = typeof f.title === 'string' && f.title.trim() ? 'title' : WHAT.find((x) => scalar(f[x]));
    raw = k ? String(f[k]) : '';
  }
  return clean(raw, TITLE_MAX) || '(untitled)';
}
const grade = (f) => {
  const s = f && typeof f === 'object' && typeof f.severity === 'string' ? f.severity.toLowerCase().replace(/[\s_-]+/g, '') : '';
  return s === 'blocking' ? 'blocking' : s === 'shouldfix' ? 'should_fix' : 'other';
};

// The review facts of an evaluated review task row, or null when its verdict check is absent or not executable.
function reviewOf(row) {
  const checks = (row.results && Array.isArray(row.results.checks)) ? row.results.checks : [];
  const v = checks.find((c) => c && c.kind === 'verdict');
  if (!v || v.executable !== true || !v.detail || typeof v.detail !== 'object') return null;
  const d = v.detail;
  const out = { verdict: d.verdict === 'holds' ? 'holds' : 'refuted', ...(d.tree_changed === true ? { tree_changed: true } : {}), summary: clean(d.summary || '', 120), blocking: { n: 0, titles: [] }, should_fix: { n: 0, titles: [] }, other: 0 };
  for (const f of Array.isArray(d.findings) ? d.findings : []) {
    const g = grade(f);
    if (g === 'other') { out.other += 1; continue; }
    out[g].n += 1; if (out[g].titles.length < TITLES_KEPT) out[g].titles.push(titleOf(f));
  }
  return out;
}

const TREE = 'tree changed'; // detail.tree_changed: the reviewer altered the tree it judged, so its verdict is suspect (a fact, not its words)
const has = (r) => r.blocking.n + r.should_fix.n > 0;
const counts = (r) => `${r.verdict}${r.tree_changed ? `, ${TREE}` : ''}, ${r.blocking.n} blocking, ${r.should_fix.n} should-fix${r.other ? `, ${r.other} other` : ''}`;
// The short form when the counts do not fit: it still says whether findings exist and whether the tree changed. A clean review
// with an unchanged tree has nothing to add (null): its clause already says passed or not.
const brief = (r) => (r.tree_changed || has(r) ? `${r.verdict}${r.tree_changed ? `, ${TREE}` : ''}${has(r) ? ', has findings' : ''}` : null);
const titlesOf = (r) => r.blocking.titles.concat(r.should_fix.titles);
// What a clause cut to nothing else must still say: a suffix naming the findings and the changed tree of any review in it.
const flagsOf = (evs) => {
  const rv = evs.filter((e) => e.review).map((e) => e.review);
  const f = [rv.some((r) => r.tree_changed) ? TREE : '', rv.some(has) ? 'findings' : ''].filter(Boolean);
  return f.length ? ` [${f.join(', ')}]` : '';
};
const MORE = (n) => `; +${n} review${n === 1 ? '' : 's'}`;

// `parts`: one string per evaluation, `evs` the matching summaries. Returns the body (no leading space, no final '.') of at most
// `max` bytes, or null when the evaluations' own clauses do not fit. Each review gets its counts, else its short form, else is left
// out and counted in "; +N reviews"; then, when every review has its counts, titles, "(titles k of n)", and the summary. The summary
// goes first, then titles from the end.
function render(parts, evs, max) {
  if (bytes(parts.join('; ')) > max) return null;
  const idx = evs.map((e, i) => (e.review ? i : -1)).filter((i) => i >= 0);
  const extra = new Map();
  let full = true; const left = [];
  const join = () => parts.map((p, i) => (extra.has(i) ? `${p}; ${extra.get(i)}` : p)).join('; ');
  idx.forEach((i, j) => {
    const r = evs[i].review;
    const reserve = j < idx.length - 1 || left.length ? bytes(MORE(9)) + bytes(' [tree changed, findings]') : 0; // a later review may be left out and need the marker
    for (const [t, isFull] of [[counts(r), true], [brief(r), false]]) {
      if (!t) break;
      extra.set(i, t);
      if (bytes(join()) <= max - reserve) { if (!isFull) full = false; return; }
      extra.delete(i);
    }
    full = false;
    if (brief(r)) left.push(evs[i]); // a clean review with its tree unchanged has nothing to say: its clause is enough
  });
  const base = join() + (left.length ? `${MORE(left.length)}${flagsOf(left)}` : '');
  if (bytes(base) > max) return null;
  const rv = idx.map((i) => evs[i].review);
  if (!full) return base;
  const all = rv.map(titlesOf);
  const n = rv.reduce((a, r) => a + r.blocking.n + r.should_fix.n, 0); // all of them, listed or not
  const have = all.reduce((a, t) => a + t.length, 0);
  const withTitles = (k) => {
    let left = k;
    const groups = all.map((t) => { const g = t.slice(0, left); left -= g.length; return g; }).filter((g) => g.length);
    const body = groups.map((g) => g.map((t) => `"${t}"`).join('; ')).join(' / ');
    return `${base}${body ? `: ${body}` : ''}${k < n ? ` (titles ${k} of ${n})` : ''}`;
  };
  let text = base;
  if (n) {
    let k = have;
    while (k > 0 && bytes(withTitles(k)) > max) k -= 1;
    text = bytes(withTitles(k)) <= max ? withTitles(k) : base;
    if (text === base && bytes(withTitles(0)) <= max) text = withTitles(0);
  }
  for (const r of rv) {
    const room = max - bytes(text) - bytes('; summary ""');
    if (r.summary && room >= SUMMARY_MIN) text += `; summary "${cut(r.summary, room)}"`;
  }
  return text;
}

module.exports = { reviewOf, render, flagsOf, bytes, cut, titleOf, grade, clean, cleanLine, cleanPath, quote, qcut, q, qPath, qLine, TITLE_MAX, SUMMARY_MIN };
