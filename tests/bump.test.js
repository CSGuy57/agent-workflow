const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { repin, lockCommand, prBody } = require('../tools/bump');
const { BEGIN, blockState } = require('../tools/rules');

const OLD = '0'.repeat(40), NEW = 'b'.repeat(40);
const cli = path.join(__dirname, '..', 'bin', 'agent-workflow.js');

// Only the pin's SHA changes: indentation, key order and the other entries are kept byte for byte.
const pkg = `{\n    "name": "x",\n    "devDependencies": {\n        "agent-workflow": "github:CSGuy57/agent-workflow#${OLD}",\n        "eslint": "1.0.0"\n    }\n}\n`;
const moved = repin(pkg, NEW);
assert.equal(moved.from, OLD);
assert.equal(moved.section, 'devDependencies');
assert.equal(moved.text, pkg.replace(OLD, NEW));
assert.equal(repin(pkg, NEW.toUpperCase()).text, pkg.replace(OLD, NEW), 'the SHA is written in lower case');
assert.equal(repin(moved.text, NEW).text, moved.text, 'bumping to the same commit changes nothing');

// A pin in dependencies, and a git URL spec, are moved too.
const deps = JSON.stringify({ dependencies: { 'agent-workflow': `git+https://github.com/CSGuy57/agent-workflow.git#${OLD}` } }, null, 2);
assert.equal(JSON.parse(repin(deps, NEW).text).dependencies['agent-workflow'], `git+https://github.com/CSGuy57/agent-workflow.git#${NEW}`);

// Refused: a short or moving ref, no dependency, a branch or tag pin (it would move by itself).
assert.throws(() => repin(pkg, 'abc1234'), /full 40-character/);
assert.throws(() => repin('{"dependencies":{}}', NEW), /no agent-workflow dependency/);
assert.throws(() => repin('{"dependencies":{"agent-workflow":"github:CSGuy57/agent-workflow#main"}}', NEW), /not to a full commit SHA/);
assert.throws(() => repin('{"dependencies":{"agent-workflow":"github:CSGuy57/agent-workflow#v0.3.0"}}', NEW), /not to a full commit SHA/);

// The lockfile is updated by the project's own manager, lockfile only, never running install scripts.
const project = files => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-bump-'));
  spawnSync('git', ['init', '-q'], { cwd: dir });
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text);
  return dir;
};
assert.equal(lockCommand(project({ 'package.json': pkg })), null, 'no lockfile, nothing to update');
assert.deepEqual(lockCommand(project({ 'package.json': pkg, 'package-lock.json': '{}' })).slice(0, 3), ['npm', 'install', '--package-lock-only']);
assert.deepEqual(lockCommand(project({ 'package.json': pkg, 'pnpm-lock.yaml': '' })), ['pnpm', 'install', '--lockfile-only', '--ignore-scripts']);
assert.ok(lockCommand(project({ 'package.json': pkg, 'package-lock.json': '{}' })).includes('--ignore-scripts'));
assert.throws(() => lockCommand(project({ 'package.json': pkg, 'yarn.lock': '' })), /Yarn 1/);
assert.deepEqual(lockCommand(project({ 'package.json': pkg, 'yarn.lock': '', '.yarnrc.yml': '' })), ['yarn', 'install', '--mode=update-lockfile']);

// The PR description names both commits, links the comparison, and says whether the rules changed.
const body = prBody({ from: OLD, to: NEW, rulesChanged: true, commits: ['abc1234 Fix a thing'], rulesFile: 'AGENTS.md' });
assert.match(body, new RegExp(`compare/${OLD}\\.\\.\\.${NEW}`));
assert.match(body, /Shared rules:\*\* changed/);
assert.match(body, /- abc1234 Fix a thing/);
assert.match(body, /never merges/);
assert.match(prBody({ from: OLD, to: NEW, rulesChanged: false, commits: null, rulesFile: 'AGENTS.md' }), /Shared rules:\*\* unchanged/);
const many = prBody({ from: OLD, to: NEW, rulesChanged: false, commits: Array.from({ length: 40 }, (_, i) => `c${i}`), rulesFile: 'AGENTS.md' });
assert.match(many, /and 10 more/, 'a long history is cut short');

// The CLI, in a project with no lockfile: moves the pin, re-syncs a drifted rules block, writes the description.
const dir = project({ 'package.json': pkg, 'AGENTS.md': `# Rules\n\nProject rule.\n\n${BEGIN}\nold text\n<!-- agent-workflow:end -->\n` });
const out = path.join(dir, '..', `${path.basename(dir)}-body.md`);
const r = spawnSync(process.execPath, [cli, 'bump', '--ref', NEW, '--body', out], { cwd: dir, encoding: 'utf8' });
assert.equal(r.status, 0, r.stderr);
assert.equal(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'), pkg.replace(OLD, NEW));
const rules = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
assert.equal(blockState(rules), 'current');
assert.ok(rules.startsWith('# Rules\n\nProject rule.\n'), 'project text kept');
assert.match(fs.readFileSync(out, 'utf8'), /Shared rules:\*\* changed/);
const twice = spawnSync(process.execPath, [cli, 'bump', '--ref', NEW], { cwd: dir, encoding: 'utf8' });
assert.equal(twice.status, 0);
assert.match(twice.stdout, /already pinned/);
assert.match(twice.stdout, /already current/);

// Errors exit 1 and leave the project alone.
const none = project({ 'package.json': '{"name":"x"}\n' });
const bad = spawnSync(process.execPath, [cli, 'bump', '--ref', NEW], { cwd: none, encoding: 'utf8' });
assert.equal(bad.status, 1);
assert.match(bad.stderr, /no agent-workflow dependency/);
assert.equal(spawnSync(process.execPath, [cli, 'bump'], { cwd: none }).status, 1);

// The adopters list the workflow reads: owner/name entries, no duplicates.
const adopters = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'adopters.json'), 'utf8'));
assert.ok(Array.isArray(adopters.repos) && adopters.repos.length);
for (const repo of adopters.repos) assert.match(repo, /^[\w.-]+\/[\w.-]+$/);
assert.equal(new Set(adopters.repos.map(r => r.toLowerCase())).size, adopters.repos.length);
const workflow = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'bump-adopters.yml'), 'utf8');
assert.match(workflow, /adopters\.json/);
assert.match(workflow, /agent-workflow\.js bump --ref/);
assert.doesNotMatch(workflow, /auto_merge|\/merge\b/, 'the workflow never merges');

console.log('bump tests passed');
