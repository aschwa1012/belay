'use strict';
// read-refusal.cjs — whether a rejected read is an ANSWER of a healthy store (a refusal: the core's own error with a code that is not the store's trouble) or a failure to read it.
// The headless outage wake counts only the second. The core's error shape is the test (errors.cjs: CoreError, a code from CODES), never the message. A code the store raises about itself
// (no owner, owner lost, timeout, shutdown, internal, locked, a newer schema, an unbound or unclaimable bind) is a failure to read; so is anything that is not a core error at all
// (a pipe or database error, a read the caller bounded: an unknown outcome).

const { CODES } = require('../core/errors.cjs');

const STORE_TROUBLE = new Set(['E_NO_OWNER', 'E_OWNER_LOST', 'E_TIMEOUT', 'E_SHUTDOWN', 'E_INTERNAL', 'E_LOCKED', 'E_SCHEMA_NEWER', 'E_UNBOUND', 'E_BIND']);

const isRefusal = (e) => !!e && typeof e === 'object' && typeof e.code === 'string' && CODES.has(e.code) && !STORE_TROUBLE.has(e.code);

module.exports = { isRefusal };
