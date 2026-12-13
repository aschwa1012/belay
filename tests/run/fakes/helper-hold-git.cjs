'use strict';
// helper-hold-git.cjs: the body of a git alias (`git -c alias.hold=!node <this> <started> <release> hold`), so a real git call stays in
// flight until the test releases it. Writes <started> when it runs, exits when <release> exists.
const fs = require('node:fs');
const [started, release] = process.argv.slice(2);
fs.writeFileSync(started, String(process.pid));
const t = setInterval(() => { if (fs.existsSync(release)) { clearInterval(t); process.exit(0); } }, 20);
