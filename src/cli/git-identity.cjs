'use strict';
// git-identity.cjs - whether git has a name and an email for the commits and merges a run makes, read from the environment and the files
// git reads, and never by running git (a read command starts no process). States: set, not_set (no file read here holds both), unknown
// (a file includes another one, which is not followed, or git was not found, so its system file was not either). not_set is not proof that a
// commit fails: git on a Windows domain can make up a name and an email from the account, so nothing is refused over it.

const fs = require('node:fs');
const path = require('node:path');

const FIX = ['git config --global user.name "Your Name"', 'git config --global user.email "you@example.com"'];

const readText = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };

// Every config file git may read for `dir`: more places than one git would use is harmless, one too few would call a working setup unset.
function configFiles(dir, env, git) {
  const homes = env.HOME ? [env.HOME] : [env.HOMEDRIVE && env.HOMEPATH ? env.HOMEDRIVE + env.HOMEPATH : null, env.USERPROFILE].filter(Boolean);
  const up = git ? path.dirname(path.dirname(git)) : null; // <install>/cmd/git.exe or <install>/mingw64/bin/git.exe
  const repo = require('./repo-state.cjs').locate(dir);
  return [
    ...(env.GIT_CONFIG_SYSTEM ? [env.GIT_CONFIG_SYSTEM] : [...(up ? [`${up}/etc/gitconfig`, `${path.dirname(up)}/etc/gitconfig`] : []), ...(env.PROGRAMDATA ? [`${env.PROGRAMDATA}/Git/config`] : [])]),
    ...(env.GIT_CONFIG_GLOBAL ? [env.GIT_CONFIG_GLOBAL] : [...(env.XDG_CONFIG_HOME ? [`${env.XDG_CONFIG_HOME}/git/config`] : []), ...homes.flatMap((h) => [`${h}/.gitconfig`, `${h}/.config/git/config`])]),
    ...(repo && repo.gitdir ? [`${repo.common}/config`, `${repo.gitdir}/config.worktree`] : []),
  ];
}

// { name, email, includes }: which of the two keys the text sets, under user, author or committer, and whether it includes another file.
function readConfig(text) {
  const out = { name: false, email: false, includes: false };
  let section = '';
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const head = /^\s*\[\s*([\w.-]+)[^\]]*\](.*)$/.exec(raw); // a key may follow its section on the same line
    if (head) section = head[1].toLowerCase();
    if (section === 'include' || section === 'includeif') out.includes = true;
    const key = /^\s*(name|email)\s*=\s*"?[^\s"#;]/i.exec(head ? head[2] : raw);
    if (key && /^(user|author|committer)$/.test(section)) out[key[1].toLowerCase()] = true;
  }
  return out;
}

// { state } for the project folder `dir`.
function gitIdentity(dir, env = process.env) {
  const git = require('../core/git-safe.cjs').findGit(env);
  const read = configFiles(dir, env, git).map((f) => readConfig(readText(f)));
  const name = !!(env.GIT_COMMITTER_NAME || env.GIT_AUTHOR_NAME) || read.some((r) => r.name);
  const email = !!(env.GIT_COMMITTER_EMAIL || env.GIT_AUTHOR_EMAIL || env.EMAIL) || read.some((r) => r.email);
  if (name && email) return { state: 'set' };
  return { state: !git || read.some((r) => r.includes) ? 'unknown' : 'not_set' };
}

module.exports = { gitIdentity, FIX };
