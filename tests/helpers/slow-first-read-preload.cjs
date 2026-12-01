'use strict';
// slow-first-read-preload.cjs — fault injection for one child process, loaded with --require (never product code). Env: SLOW_SRC (src/core).
// The first read served from a copy stalls on a 60 s timer AFTER the copy's Store is open, as a slow process snapshot would, so a command with
// its own bound on each part gives up on it and exits while a database holds the copy.
const path = require('node:path');

const { Engine } = require(path.join(process.env.SLOW_SRC, 'engine.cjs'));
const real = Engine.prototype.handle;
let slowed = false;
Engine.prototype.handle = async function handle(method, params) {
  if (!slowed && this.store && this.owner == null) { slowed = true; await new Promise((r) => setTimeout(r, 60000)); }
  return real.call(this, method, params);
};
