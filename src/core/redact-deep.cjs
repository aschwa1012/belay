'use strict';
// redact-deep.cjs: the redaction of redact.cjs over every string inside a value. No I/O.

const { redact, secretName, looseName, randomish, marker, isMarker } = require('./redact.cjs');

// Strings anywhere inside plain objects and arrays are redacted, and a string under
// a secret-named key (secretName, an Authorization header, or a bare key or auth
// holding a random-looking value) is replaced whole, since the key is its context.
// The walk is iterative, so depth costs no stack; a cycle is refused with E_ARGS.
const secretKey = (key, v) => secretName(key) || /^(?:proxy-)?authorization$/i.test(key) || (looseName(key) && randomish(v));

function redactDeep(value) {
  const redactions = {};
  const count = (kind, n) => { redactions[kind] = (redactions[kind] || 0) + n; };
  const leaf = (v, key) => {
    if (typeof v !== 'string') return v;
    if (key !== undefined && v !== '' && !isMarker(v) && secretKey(key, v)) { count('env_secret', 1); return marker('env_secret'); }
    const r = redact(v);
    for (const [k, n] of Object.entries(r.redactions)) count(k, n);
    return r.text;
  };
  // Only plain objects and arrays are walked; a Date, Map or Buffer passes through.
  const walked = (v) => Array.isArray(v) || (v !== null && typeof v === 'object' &&
    (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null));
  const stack = [];
  const open = new Set();
  const enter = (src) => {
    if (open.has(src)) throw Object.assign(new TypeError('redactDeep: the value contains a cycle'), { code: 'E_ARGS' });
    open.add(src);
    const dst = Array.isArray(src) ? new Array(src.length) : {};
    stack.push({ src, dst, keys: Object.keys(src), i: 0 });
    return dst;
  };
  if (!walked(value)) return { value: leaf(value), redactions };
  const root = enter(value);
  while (stack.length > 0) {
    const f = stack[stack.length - 1];
    if (f.i === f.keys.length) { open.delete(f.src); stack.pop(); continue; }
    const k = f.keys[f.i++];
    const v = f.src[k];
    // defineProperty keeps an own `__proto__` key as data instead of a prototype.
    Object.defineProperty(f.dst, k, { value: walked(v) ? enter(v) : leaf(v, k), enumerable: true, writable: true, configurable: true });
  }
  return { value: root, redactions };
}

module.exports = { redactDeep };
