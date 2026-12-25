'use strict';
// git-identity.cjs - whether git has a name and an email for the commits and merges a run makes, read from git's configuration files and
// never by running git (a read command starts no process). A worker commits for itself, and its environment (src/run/env.cjs) drops the
// variables that name an identity or move a config file, GIT_CONFIG_GLOBAL apart, so none of those is read here. States: set, not_set (the
// files do not hold both), unknown (a file includes another one, which is not followed, or git was not found, so its system file was not
// either). not_set is not proof that a commit fails: git on a Windows domain can make up a name and an email from the account.

const fs = require('node:fs');
const path = require('node:path');

const FIX = ['git config --global user.name "Your Name"', 'git config --global user.email "you@example.com"'];

const readText = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };

// The config files git may read for `dir`. With no HOME, git takes one of two folders; both are read, so a working setup is not called unset.
function configFiles(dir, env, git) {
  const homes = env.HOME ? [env.HOME] : [env.HOMEDRIVE && env.HOMEPATH ? env.HOMEDRIVE + env.HOMEPATH : null, env.USERPROFILE].filter(Boolean);
  const up = git && !env.GIT_CONFIG_NOSYSTEM ? path.dirname(path.dirname(git)) : null; // <install>/cmd/git.exe or <install>/mingw64/bin/git.exe
  const repo = require('./repo-state.cjs').locate(dir);
  return [
    ...(up ? [`${up}/etc/gitconfig`, `${path.dirname(up)}/etc/gitconfig`] : []),
    ...(env.GIT_CONFIG_GLOBAL ? [env.GIT_CONFIG_GLOBAL] : homes.flatMap((h) => [`${h}/.gitconfig`, `${h}/.config/git/config`])),
    ...(repo && repo.gitdir ? [`${repo.common}/config`, `${repo.gitdir}/config.worktree`] : []),
  ];
}

// { name, email, includes }: which of the two `user` keys the text sets, and whether it includes another file.
function readConfig(text) {
  const out = { name: false, email: false, includes: false };
  let section = '';
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const head = /^\s*\[\s*([\w.-]+)[^\]]*\](.*)$/.exec(raw); // a key may follow its section on the same line
    if (head) section = head[1].toLowerCase();
    if (section === 'include' || section === 'includeif') out.includes = true;
    const key = /^\s*(name|email)\s*=\s*"?[^\s"#;]/i.exec(head ? head[2] : raw);
    if (key && section === 'user') out[key[1].toLowerCase()] = true;
  }
  return out;
}

// { state } for the project folder `dir`.
function gitIdentity(dir, env = process.env) {
  const git = require('../core/git-safe.cjs').findGit(env);
  const read = configFiles(dir, env, git).map((f) => readConfig(readText(f)));
  if (read.some((r) => r.name) && read.some((r) => r.email)) return { state: 'set' };
  return { state: !git || read.some((r) => r.includes) ? 'unknown' : 'not_set' };
}

module.exports = { gitIdentity, FIX };
