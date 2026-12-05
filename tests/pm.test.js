// tools/pm.js: which package manager a project uses, and how it installs and tests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { packageManager, runScript, command } = require('../tools/pm');

const project = files => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-pm-'));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
};
const pick = dir => { const p = packageManager(dir); return [p.name, p.install.join(' '), p.test.join(' ')]; };

assert.deepEqual(pick(project({})), ['npm', 'npm ci', 'npm test'], 'nothing to go on: npm');
assert.deepEqual(pick(project({ 'package-lock.json': '{}' })), ['npm', 'npm ci', 'npm test']);
assert.deepEqual(pick(project({ 'pnpm-lock.yaml': '' })), ['pnpm', 'pnpm install --frozen-lockfile', 'pnpm test']);
assert.deepEqual(pick(project({ 'yarn.lock': '' })), ['yarn', 'yarn install --frozen-lockfile', 'yarn test']);
assert.deepEqual(pick(project({ 'yarn.lock': '', '.yarnrc.yml': '' })), ['yarn', 'yarn install --immutable', 'yarn test'], 'Yarn 2+');
assert.deepEqual(pick(project({ 'bun.lockb': '' })), ['bun', 'bun install --frozen-lockfile', 'bun test']);
// package.json's packageManager field wins over a stray lockfile.
assert.deepEqual(pick(project({ 'package-lock.json': '{}', 'package.json': '{ "packageManager": "pnpm@10.4.1+sha512.abc" }' }))[0], 'pnpm');
assert.deepEqual(pick(project({ 'package.json': '﻿{ "packageManager": "yarn@4.1.0" }' }))[1], 'yarn install --immutable');
assert.deepEqual(pick(project({ 'package.json': '{ "packageManager": "yarn@1.22.0" }' }))[1], 'yarn install --frozen-lockfile');
assert.deepEqual(pick(project({ 'package.json': 'not json', 'pnpm-lock.yaml': '' }))[0], 'pnpm', 'a broken package.json falls back to the lockfile');

assert.deepEqual(command(['pnpm', 'install', '--frozen-lockfile'], false), ['pnpm', ['install', '--frozen-lockfile']]);
assert.deepEqual(command(['pnpm', 'test'], true), ['cmd.exe', ['/d', '/c', 'pnpm test']], 'Windows runs the .cmd shim through cmd.exe');
assert.deepEqual(runScript('npm', 'rules', ['check']), ['npm', 'run', 'rules', '--', 'check'], 'npm needs -- before arguments');
assert.deepEqual(runScript('pnpm', 'rules', ['check']), ['pnpm', 'run', 'rules', 'check'], 'pnpm would pass a -- on to the script');
assert.deepEqual(runScript('npm', 'status'), ['npm', 'run', 'status']);
console.log('pm tests: passed');
