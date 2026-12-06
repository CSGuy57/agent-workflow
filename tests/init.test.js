const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { plan } = require('../tools/init');

const cli = path.join(__dirname, '..', 'bin', 'agent-workflow.js');
const SHA = 'a'.repeat(40);
const project = files => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-init-'));
  spawnSync('git', ['init', '-q'], { cwd: dir });
  for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text); }
  return dir;
};
const init = (dir, ...args) => spawnSync(process.execPath, [cli, 'init', ...args], { cwd: dir, encoding: 'utf8' });
const read = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8');
const link = (target, at, type) => { try { fs.symlinkSync(target, at, type); return true; } catch { return false; } };

// An empty project gets the settings file and a rules file with the shared block; no test file is invented.
const bare = project({});
assert.equal(init(bare, '--owner', 'Sam').status, 0);
assert.deepEqual(JSON.parse(read(bare, 'agent-workflow.json')), { owner: 'Sam' });
assert.match(read(bare, 'AGENTS.md'), /agent-workflow:begin/);
assert.equal(fs.existsSync(path.join(bare, 'tests')), false);
const again = init(bare);
assert.match(again.stdout, /nothing to change/, 'a second run changes nothing');
assert.match(again.stdout, /No package\.json/, 'a project without package.json is told how the check runs');

// A Node project: dependency pinned to a full SHA, missing scripts added, existing ones kept.
const node = project({ 'package.json': JSON.stringify({ name: 'x', scripts: { status: 'my status', test: 'node tests/smoke.js' } }), 'tests/smoke.js': '', 'AGENTS.md': '# Mine\n\nKeep this.  \n' });
const refused = init(node);
assert.equal(refused.status, 1); assert.match(refused.stderr, /pass --ref/, 'no dependency without a pinned commit');
assert.equal(read(node, 'AGENTS.md').includes('agent-workflow:begin'), false, 'a refused run writes nothing');
for (const bad of ['main', 'abc123', 'v1.0']) assert.match(init(node, '--ref', bad).stderr, /full 40-character commit SHA/, `rejects --ref ${bad}`);
assert.equal(init(node, '--ref', SHA, '--dry-run').status, 0);
assert.equal(fs.existsSync(path.join(node, 'agent-workflow.json')), false, '--dry-run writes nothing');
const done = init(node, '--ref', SHA);
assert.equal(done.status, 0);
const pkg = JSON.parse(read(node, 'package.json'));
assert.equal(pkg.devDependencies['agent-workflow'], `github:CSGuy57/agent-workflow#${SHA}`, 'a development tool: pinned in devDependencies');
assert.equal(pkg.dependencies, undefined, 'no empty dependencies list is added');
assert.equal(pkg.scripts.status, 'my status', 'an existing script is never overwritten');
assert.equal(pkg.scripts.review, 'agent-workflow review');
assert.equal(pkg.scripts.test, 'node tests/smoke.js', 'the project\'s own test command is never replaced');
assert.match(done.stdout, /NOTE: Add the drift check to this project's test command/, 'and the missing registration is reported');
assert.ok(read(node, 'AGENTS.md').startsWith('# Mine\n\nKeep this.  \n'), 'project text kept verbatim');
assert.equal(fs.existsSync(path.join(node, 'tests', 'workflow.test.js')), false, 'no generated JS test (ESM, workspaces, non-Node projects)');

// A project with no test script gets one that runs the check; a BOM-prefixed package.json is read.
const bom = project({ 'package.json': '﻿' + JSON.stringify({ name: 'y' }) });
assert.equal(init(bom, '--ref', SHA).status, 0);
assert.equal(JSON.parse(read(bom, 'package.json')).scripts.test, 'agent-workflow rules check');

// An existing config decides where the rules live.
const custom = project({ 'agent-workflow.json': '{ "agentsFile": "docs/agent-rules.md" }' });
assert.equal(init(custom).status, 0);
assert.ok(fs.existsSync(path.join(custom, 'docs', 'agent-rules.md')) && !fs.existsSync(path.join(custom, 'AGENTS.md')), 'block goes to the configured file');
assert.equal(spawnSync(process.execPath, [cli, 'rules', 'check'], { cwd: custom }).status, 0, 'and rules check agrees');
assert.equal(init(project({ 'agent-workflow.json': '{ "agentsFile": "../x.md" }' })).status, 1, 'an unsafe configured path is refused');

// Links: nothing is written through a symlink, a dangling symlink or a linked folder.
const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-outside-'));
fs.writeFileSync(path.join(outside, 'shared.md'), '# shared\n');
const linked = project({});
if (link(path.join(outside, 'shared.md'), path.join(linked, 'AGENTS.md'))) {
  const r = init(linked);
  assert.equal(r.status, 1); assert.match(r.stderr, /is a link/);
  assert.equal(read(outside, 'shared.md') === undefined, false);
  assert.equal(fs.readFileSync(path.join(outside, 'shared.md'), 'utf8'), '# shared\n', 'the file behind the link is untouched');
  assert.equal(fs.existsSync(path.join(linked, 'agent-workflow.json')), false, 'nothing else was written either');
}
const dangling = project({});
if (link(path.join(outside, 'nope.md'), path.join(dangling, 'AGENTS.md'))) {
  assert.equal(init(dangling).status, 1, 'a dangling link counts as present');
  assert.equal(fs.existsSync(path.join(outside, 'nope.md')), false, 'nothing created through it');
}
const dirLink = project({ 'package.json': JSON.stringify({ name: 'z' }), 'agent-workflow.json': '{ "agentsFile": "docs/rules.md" }' });
if (link(outside, path.join(dirLink, 'docs'), 'junction')) {
  assert.equal(init(dirLink, '--ref', SHA).status, 1, 'a linked folder on the way is refused');
  assert.equal(fs.existsSync(path.join(outside, 'rules.md')), false);
}

// Broken markers stop init without touching the file.
const broken = project({ 'AGENTS.md': '<!-- agent-workflow:begin -->\nhalf\n' });
const r = init(broken);
assert.equal(r.status, 1); assert.match(r.stderr, /duplicated, nested or unpaired/);
assert.equal(read(broken, 'AGENTS.md'), '<!-- agent-workflow:begin -->\nhalf\n');

// An installed copy with different shared rules stops init (a fresh setup would fail its first drift check).
const stale = project({});
fs.mkdirSync(path.join(stale, 'node_modules', 'agent-workflow', 'rules'), { recursive: true });
fs.writeFileSync(path.join(stale, 'node_modules', 'agent-workflow', 'rules', 'shared-rules.md'), 'older rules\n');
assert.match(init(stale).stderr, /different shared rules/);
assert.equal(fs.existsSync(path.join(stale, 'AGENTS.md')), false);

// A dependency already present (devDependencies too) is left alone, and no --ref is needed.
const dev = project({ 'package.json': JSON.stringify({ devDependencies: { 'agent-workflow': 'github:CSGuy57/agent-workflow#' + SHA } }) });
assert.equal(init(dev).status, 0);
assert.equal(JSON.parse(read(dev, 'package.json')).devDependencies['agent-workflow'], 'github:CSGuy57/agent-workflow#' + SHA);
assert.deepEqual(plan(dev).steps, [], 'after init, plan finds nothing to do');
// The commands init names follow the project's package manager; npm's are unchanged.
assert.match(done.stdout, /append `&& npm run rules -- check`/);
assert.match(done.stdout, /Next: npm install, then npm test\. .*`npm run rules -- sync`/);
const withTest = JSON.stringify({ name: 'p', scripts: { test: 'vitest run' } });
for (const [files, pm, check] of [
  [{ 'pnpm-lock.yaml': '' }, 'pnpm', 'pnpm run rules check'],
  [{ 'yarn.lock': '' }, 'yarn', 'yarn run rules check'],
  [{ 'bun.lock': '' }, 'bun', 'bun run rules check'],
]) {
  const dir = project({ 'package.json': withTest, ...files });
  const out = init(dir, '--ref', SHA);
  assert.equal(out.status, 0);
  assert.match(out.stdout, new RegExp(`append \`&& ${check}\``), `${pm}: no npm-only \`--\` in the drift check it suggests`);
  assert.match(out.stdout, new RegExp(`Next: ${pm} install, then ${pm} test\\. .*\`${check.replace('check', 'sync')}\``));
  assert.doesNotMatch(out.stdout, /\bnpm\b/, `${pm}: init never names npm`);
}
assert.equal(plan(project({ 'package.json': '{ "packageManager": "pnpm@10.4.1" }' }), { ref: SHA }).pm, 'pnpm', 'the packageManager field decides');
// A test command that already runs the check, in any manager's spelling, is not reported again.
for (const test of ['vitest run && npm run rules -- check', 'vitest run && pnpm run rules check', 'agent-workflow rules check'])
  assert.equal(plan(project({ 'package.json': JSON.stringify({ scripts: { test }, devDependencies: { 'agent-workflow': 'x' } }) })).notes.length, 0, test);
console.log('init tests: passed');

// A project with no package.json (Python, Gradle robot code, anything else): with --ref, a dev-only package.json
// that pins the tools in devDependencies and runs the project's own tests, then the drift check.
const { projectKinds, pythonExtras, setupSteps, withVenv, testScript } = require('../tools/project');
const { gradleWords } = require('../tools/gradle');
const py = project({ 'pyproject.toml': '[project]\nname = "x"\n\n[project.optional-dependencies]\ndev = ["pytest", "ruff"]\nplot = ["matplotlib"]\n"test" = ["x"]\n\n[tool.ruff]\n' });
assert.match(init(py).stdout, /--ref SHA[\s\S]*dev-only package\.json/, 'without --ref: told how to get one, nothing invented');
assert.equal(fs.existsSync(path.join(py, 'package.json')), false);
assert.equal(init(py, '--ref', SHA).status, 0);
const pyPkg = JSON.parse(read(py, 'package.json'));
assert.equal(pyPkg.private, true);
assert.deepEqual(pyPkg.devDependencies, { 'agent-workflow': `github:CSGuy57/agent-workflow#${SHA}` });
assert.equal(pyPkg.dependencies, undefined);
assert.equal(pyPkg.scripts.test, 'python -m ruff check . && python -m pytest -q && agent-workflow rules check');
assert.equal(pyPkg.scripts.review, 'agent-workflow review');
assert.match(pyPkg.name, /-dev$/);
assert.match(init(py).stdout, /nothing to change/, 'and a second run keeps it');
assert.deepEqual(projectKinds(py), ['python']);
assert.deepEqual(pythonExtras(read(py, 'pyproject.toml')), ['dev', 'plot', 'test']);
const steps = setupSteps(py, { windows: false });
assert.deepEqual(steps.map(s => s.words), [['python3', '-m', 'venv', '.venv'], [path.join('.venv', 'bin', 'python'), '-m', 'pip', 'install', '--quiet', '-e', '.[dev,test]']], 'the default extras it defines');
assert.equal(setupSteps(py, { extras: ['dev', 'plot'], windows: true })[1].words.join(' '), `${path.join('.venv', 'Scripts', 'python.exe')} -m pip install --quiet -e .[dev,plot]`, 'configured extras; Windows paths');
assert.deepEqual(withVenv({ PATH: '/usr/bin' }, py, false), { PATH: '/usr/bin' }, 'no .venv: the environment as given');
fs.mkdirSync(path.join(py, '.venv'));
const venvEnv = withVenv({ Path: 'C:\\Windows', X: '1' }, py, true);
assert.equal(venvEnv.Path, `${path.join(py, '.venv', 'Scripts')};C:\\Windows`, 'Windows: its Path key, scripts first');
assert.equal(venvEnv.VIRTUAL_ENV, path.join(py, '.venv'));
assert.equal(venvEnv.PATH, undefined, 'no second PATH key');
assert.equal(withVenv({ PATH: '/usr/bin' }, py, false).PATH, `${path.join(py, '.venv', 'bin')}:/usr/bin`);
assert.deepEqual(setupSteps(project({ 'requirements.txt': 'x\n' }), { windows: false }).map(s => s.words[s.words.length - 1]), ['.venv', 'requirements.txt'], 'requirements.txt alone');

const robot = project({ gradlew: '#!/bin/sh\n', 'build.gradle': 'plugins {}\n' });
assert.equal(init(robot, '--ref', SHA).status, 0);
assert.equal(JSON.parse(read(robot, 'package.json')).scripts.test, 'agent-workflow gradle build && agent-workflow rules check');
assert.deepEqual(projectKinds(robot), ['gradle']);
assert.deepEqual(setupSteps(robot, { windows: false }).map(s => s.words), [['./gradlew', '--no-daemon', 'assemble']]);
assert.deepEqual(setupSteps(robot, { windows: true })[0].words[0], 'gradlew.bat');
const withLib = project({ gradlew: '#!/bin/sh\n', '.gitmodules': '[submodule "lib"]\n\tpath = lib\n' });
assert.deepEqual(setupSteps(withLib, { windows: false }).map(s => s.words), [['git', 'submodule', 'update', '--init', '--recursive'], ['./gradlew', '--no-daemon', 'assemble']], 'submodules first, then the build');
assert.deepEqual(setupSteps(project({ 'package.json': '{}', '.gitmodules': '' })).map(s => s.what), ['git submodules'], 'any project with submodules');
assert.deepEqual(gradleWords(robot, ['test'], true), ['gradlew.bat', 'test']);
assert.deepEqual(gradleWords(project({ 'build.gradle': '' }), ['test'], false), ['gradle', 'test'], 'no wrapper: gradle on PATH');
assert.equal(testScript(project({})), 'agent-workflow rules check', 'any other project: the drift check');
assert.deepEqual(setupSteps(project({ 'package.json': '{}' })), [], 'a Node project needs nothing more');
console.log('init tests (project kinds): passed');
