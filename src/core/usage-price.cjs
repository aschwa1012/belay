'use strict';
// usage-price.cjs — the price table and the per-message dollar arithmetic shared by the transcript reader (cli) and the
// estimate a killed worker's row carries (core). Cost here is an ESTIMATE at API rates from a message's own usage, never a
// figure Claude Code reported; a subscription user pays nothing per token.

// Dollars per million tokens, keyed by the exact message.model. Source: Anthropic first-party rates in the Claude API
// reference's model table (cached 2026-11-03). A model with `tiers` is priced per message by
// its prompt size (input + cache_creation + cache_read): the first tier whose `up_to` is not exceeded.
// claude-opus-5-6 and claude-sonnet-5-6: input, output and cache read are from the same table as cached 2026-12-10 (the same as the
// 5.5 rows); that table lists no cache write rates for them, so those use the same 1.25x and 2x input ratio the 5.5 rows follow.
// Cache writes are not listed in that table for claude-fable-5-2 and claude-mythos-5-2: their 5-minute and 1-hour write rates
// ($10 and $16) are derived from the 1.25x and 2x input ratio every other row follows, not quoted.
const R = (input, output, cache_read, cache_write_5m, cache_write_1h) => ({ input, output, cache_read, cache_write_5m, cache_write_1h });
const BUILTIN = Object.freeze({
  'claude-opus-5-6': R(4, 20, 0.20, 5, 8),
  'claude-opus-5-5': R(4, 20, 0.20, 5, 8),
  'claude-sonnet-5-6': R(2, 10, 0.10, 2.50, 4),
  'claude-sonnet-5-5': R(2, 10, 0.10, 2.50, 4),
  'claude-fable-5-1': R(10, 50, 0.25, 12.50, 20),
  'claude-fable-5-2': R(8, 40, 0.20, 10, 16),
  'claude-mythos-5-2': R(8, 40, 0.20, 10, 16),
  'claude-haiku-5-5': { tiers: [{ up_to: 100000, ...R(0.10, 0.50, 0.01, 0.125, 0.20) }, { up_to: Infinity, ...R(0.50, 2.50, 0.05, 0.625, 1.00) }] },
});

// The table in force: the built-in rows, with a project's `prices` block (belay.config.json) merged over them by configure().
// One shared object, not a copy handed out: every caller takes it as a default argument, so a configure() reaches them all.
const PRICES = { ...BUILTIN };

const PRICE_FIELDS = ['input', 'output', 'cache_read', 'cache_write_5m', 'cache_write_1h'];

// Checks a `prices` block: { "<model>": { input, output, cache_read, cache_write_5m?, cache_write_1h? } } in dollars per million
// tokens. input, output and cache_read are required; a missing cache write is derived at 1.25x (5 minutes) and 2x (1 hour) of input.
// { prices } (rows ready for the table) or { error }.
function validatePrices(block) {
  if (block === undefined || block === null) return { prices: {} };
  if (typeof block !== 'object' || Array.isArray(block)) return { error: 'prices must be an object keyed by model id' };
  const prices = {};
  for (const [model, row] of Object.entries(block)) {
    if (!model) return { error: 'prices has an empty model id' };
    if (!row || typeof row !== 'object' || Array.isArray(row)) return { error: `prices.${model} must be an object with ${PRICE_FIELDS.join(', ')}` };
    if (BUILTIN[model] && BUILTIN[model].tiers) return { error: `prices.${model} cannot be set: its built-in rate depends on the size of the prompt (tiers), which a flat row would silently replace` };
    for (const k of Object.keys(row)) if (!PRICE_FIELDS.includes(k)) return { error: `prices.${model} has an unknown field "${k}" (known: ${PRICE_FIELDS.join(', ')})` };
    for (const k of ['input', 'output', 'cache_read']) {
      if (row[k] === undefined) return { error: `prices.${model}.${k} is required (dollars per million tokens)` };
    }
    for (const k of PRICE_FIELDS) {
      if (row[k] !== undefined && !(typeof row[k] === 'number' && Number.isFinite(row[k]) && row[k] >= 0)) return { error: `prices.${model}.${k} must be a number of dollars per million tokens, zero or more` };
    }
    prices[model] = R(row.input, row.output, row.cache_read, row.cache_write_5m !== undefined ? row.cache_write_5m : row.input * 1.25, row.cache_write_1h !== undefined ? row.cache_write_1h : row.input * 2);
  }
  return { prices };
}

// Puts the built-in table back and merges a validated block over it. Returns { error } for a block that does not validate (the table
// is left built-in), else { models: the ids the block priced }.
function configure(block) {
  for (const k of Object.keys(PRICES)) if (!Object.prototype.hasOwnProperty.call(BUILTIN, k)) delete PRICES[k];
  Object.assign(PRICES, BUILTIN);
  const v = validatePrices(block);
  if (v.error) return { error: v.error };
  Object.assign(PRICES, v.prices);
  return { models: Object.keys(v.prices) };
}

const grouped = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

// The one wording for what a total leaves out: "plus 1,234 tokens on <model>, no rate" (joined with "; " for several models).
// `unpriced` is [{ model, tokens: { input, output, cache_read, cache_creation } }]. The count is input, output and cache-write tokens;
// cache reads (the same context read again on every message) are not counted, so it stays the size of the work, not of the re-reading.
function unpricedText(unpriced) {
  return (unpriced || []).map((m) => {
    const t = m.tokens || {};
    return `plus ${grouped((t.input || 0) + (t.output || 0) + (t.cache_creation || 0))} tokens on ${m.model}, no rate`;
  }).join('; ');
}

function priceOf(prices, model, u) {
  const p = prices[model];
  if (!p) return null;
  if (!p.tiers) return p;
  const prompt = u.input + u.cache_read + u.cache_creation;
  return p.tiers.find((t) => prompt <= t.up_to) || null;
}

// Dollars of one message, or null when its model has no rate.
function messageUsd(prices, model, u) {
  const p = priceOf(prices, model, u);
  if (!p) return null;
  return (u.input * p.input + u.output * p.output + u.cache_read * p.cache_read + u.cc5m * p.cache_write_5m + u.cc1h * p.cache_write_1h) / 1e6;
}

module.exports = { PRICES, BUILTIN, PRICE_FIELDS, priceOf, messageUsd, validatePrices, configure, unpricedText };
