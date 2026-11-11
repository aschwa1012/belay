'use strict';
// prices-config.cjs — the `prices` block of belay.config.json: rates a user adds (or corrects) without a release, merged over the
// built-in table (src/core/usage-price.cjs) for every estimate in this process. Per model, dollars per million tokens: input, output,
// cache_read, and optionally cache_write_5m and cache_write_1h (derived at 1.25x and 2x input when left out).

const UP = require('../core/usage-price.cjs');
const { unpricedText } = UP;

// Applies a discovered config's block to the table in force. { models } (the ids it priced) or { error } with the table left built-in.
function apply(found) {
  const block = found && found.config && typeof found.config === 'object' ? found.config.prices : undefined;
  const r = UP.configure(block);
  return r.error ? { error: `belay.config.json prices: ${r.error}` } : r;
}

// What `belay settings` shows: every row of the table in force and where it came from.
function rows(found) {
  const applied = apply(found);
  const fromConfig = new Set(applied.models || []);
  const out = Object.entries(UP.PRICES).map(([model, p]) => ({ model, source: fromConfig.has(model) ? 'config' : 'built-in', ...(p.tiers ? { tiers: p.tiers.map((t) => ({ ...t, up_to: Number.isFinite(t.up_to) ? t.up_to : null })) } : { input: p.input, output: p.output, cache_read: p.cache_read, cache_write_5m: p.cache_write_5m, cache_write_1h: p.cache_write_1h }) }));
  return { rows: out, error: applied.error || null };
}

const m = (n) => `$${n}`;
function lines(view) {
  const out = ['prices (dollars per million tokens; belay.config.json "prices" adds or overrides a model):'];
  for (const r of view.rows) {
    if (r.tiers) out.push(`  ${r.model}  ${r.tiers.map((t) => `${t.up_to === null ? 'above' : `up to ${t.up_to}`}: in ${m(t.input)} out ${m(t.output)} read ${m(t.cache_read)}`).join('; ')}  (${r.source})`);
    else out.push(`  ${r.model}  in ${m(r.input)} out ${m(r.output)} read ${m(r.cache_read)} write 5m ${m(r.cache_write_5m)} 1h ${m(r.cache_write_1h)}  (${r.source})${r.input === 0 && r.output === 0 && r.cache_read === 0 && r.cache_write_5m === 0 && r.cache_write_1h === 0 ? ' all rates are 0: this model is priced at $0' : ''}`);
  }
  if (view.error) out.push(`warning: ${view.error}; the built-in table is in force`);
  return out;
}

module.exports = { apply, rows, lines, unpricedText };
