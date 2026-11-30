'use strict';
// Run by fake-claude (FAKE_SPAWN_SCRIPT): writes the temp variables this process inherited from the worker's launch to FAKE_TEMP_OUT.
// The report is written under a temporary name and renamed, so the final name exists only once its content is complete.
const fs = require('node:fs');
const out = process.env.FAKE_TEMP_OUT;
const part = `${out}.part`;
fs.writeFileSync(part, JSON.stringify({ TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR }));
fs.renameSync(part, out);
