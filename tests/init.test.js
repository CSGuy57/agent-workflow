const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { plan } = require('../tools/init');

const cli = path.join(__dirname, '..', 'bin', 'agent-workflow.js');
const project = files => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-init-'));
  spawnSync('git', ['init', '-q'], { cwd: dir });
  for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text); }
  return dir;
};
const init = (dir, ...args) => spawnSync(process.execPath, [cli, 'init', ...args], { cwd: dir, encoding: 'utf8' });
const read = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8');

// An empty project gets the settings file and a rules file with the shared block.
const bare = project({});
assert.equal(init(bare, '--owner', 'Sam').status, 0);
assert.deepEqual(JSON.parse(read(bare, 'agent-workflow.json')), { owner: 'Sam' });
assert.match(read(bare, 'AGENTS.md'), /agent-workflow:begin/);
assert.equal(fs.existsSync(path.join(bare, 'tests')), false, 'no tests folder invented');
assert.match(init(bare).stdout, /nothing to change/, 'a second run changes nothing');

// A Node project: dependency pinned to --ref, missing scripts added, existing ones kept, test file added.
const node = project({ 'package.json': JSON.stringify({ name: 'x', scripts: { status: 'my status', test: 'node t.js' } }), 'tests/a.test.js': '', 'AGENTS.md': '# Mine\n\nKeep this.  \n' });
const refused = init(node);
assert.equal(refused.status, 1); assert.match(refused.stderr, /pass --ref/, 'no dependency without a pinned commit');
assert.equal(read(node, 'AGENTS.md').includes('agent-workflow:begin'), false, 'a refused run writes nothing');
assert.equal(init(node, '--ref', 'abc123', '--dry-run').status, 0);
assert.equal(fs.existsSync(path.join(node, 'agent-workflow.json')), false, '--dry-run writes nothing');
assert.equal(init(node, '--ref', 'abc123').status, 0);
const pkg = JSON.parse(read(node, 'package.json'));
assert.equal(pkg.dependencies['agent-workflow'], 'github:CSGuy57/agent-workflow#abc123');
assert.equal(pkg.scripts.status, 'my status', 'an existing script is never overwritten');
assert.equal(pkg.scripts.review, 'agent-workflow review');
assert.equal(pkg.scripts.test, 'node t.js');
assert.ok(read(node, 'AGENTS.md').startsWith('# Mine\n\nKeep this.  \n'), 'project text kept verbatim');
assert.ok(fs.existsSync(path.join(node, 'tests', 'workflow.test.js')));
assert.match(init(node, '--ref', 'abc123').stdout, /nothing to change/);

// Broken markers stop init without touching the file.
const broken = project({ 'AGENTS.md': '<!-- agent-workflow:begin -->\nhalf\n' });
const r = init(broken);
assert.equal(r.status, 1); assert.match(r.stderr, /duplicated, nested or unpaired/);
assert.equal(read(broken, 'AGENTS.md'), '<!-- agent-workflow:begin -->\nhalf\n');

// A dependency already present (devDependencies too) is left alone, and no --ref is needed.
const dev = project({ 'package.json': JSON.stringify({ devDependencies: { 'agent-workflow': 'github:CSGuy57/agent-workflow#old' } }) });
assert.equal(init(dev).status, 0);
assert.equal(JSON.parse(read(dev, 'package.json')).devDependencies['agent-workflow'], 'github:CSGuy57/agent-workflow#old');
assert.deepEqual(plan(dev), [], 'after init, plan finds nothing to do');
console.log('init tests: passed');
