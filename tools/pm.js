// The project's package manager, so the tools install, test and name commands the way the project does: npm, pnpm,
// yarn or bun. package.json's "packageManager" field wins; else the lockfile at the project root; else npm.
const fs = require('node:fs');
const path = require('node:path');

const LOCKFILES = [['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lock', 'bun'], ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'], ['npm-shrinkwrap.json', 'npm']];
const NAMES = ['npm', 'pnpm', 'yarn', 'bun'];

// { name, install } for the project at dir. install: the words of a clean install that never changes the lockfile.
function packageManager(dir) {
  let declared = null;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8').replace(/^﻿/, ''));
    const m = /^(npm|pnpm|yarn|bun)@(\d+)?/.exec(String(pkg.packageManager || ''));
    if (m) declared = { name: m[1], major: m[2] ? Number(m[2]) : null };
  } catch { /* no package.json, or not JSON: fall back to the lockfile */ }
  const name = declared ? declared.name : (LOCKFILES.find(([f]) => fs.existsSync(path.join(dir, f))) || [, 'npm'])[1];
  // Yarn 2+ (Berry) renamed --frozen-lockfile to --immutable; .yarnrc.yml is Berry's settings file.
  const berry = name === 'yarn' && ((declared && declared.major >= 2) || fs.existsSync(path.join(dir, '.yarnrc.yml')));
  const install = name === 'npm' ? ['npm', 'ci']
    : name === 'yarn' ? ['yarn', 'install', berry ? '--immutable' : '--frozen-lockfile']
      : [name, 'install', '--frozen-lockfile'];
  return { name, install, test: [name, 'test'] };
}

// The words that run a package.json script with arguments. npm alone needs `--` before them; pnpm, yarn and bun pass
// what follows the script name through, and pnpm 7+ and bun would hand a `--` on to the script as an argument.
function runScript(name, script, args = []) {
  return [name, 'run', script, ...(args.length && name === 'npm' ? ['--'] : []), ...args];
}

// spawnSync arguments for words such as ['pnpm', 'install']: on Windows these tools are .cmd shims, which only
// cmd.exe runs.
function command(words, windows = process.platform === 'win32') {
  return windows ? ['cmd.exe', ['/d', '/c', words.join(' ')]] : [words[0], words.slice(1)];
}

module.exports = { packageManager, runScript, command, NAMES, LOCKFILES };
