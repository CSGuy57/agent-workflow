// The shared tools read their project-specific settings from agent-workflow.json, and nothing else in them
// may assume the sponsors project.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DEFAULTS, loadConfig, setConfig } = require('../tools/config');
const { buildBrief } = require('../tools/dispatch');
const { isGeneratedPath } = require('../tools/review-diff');

const fx = name => path.join(__dirname, 'fixtures', name);

assert.deepEqual(loadConfig(fx('empty')), DEFAULTS, 'no file: neutral defaults');
assert.equal(loadConfig(fx('neutral')).owner, 'Sam');
assert.equal(loadConfig(fx('neutral')).handoffFile, 'HANDOFF.md', 'unset keys keep their defaults');

const bad = body => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-config-'));
  fs.writeFileSync(path.join(dir, 'agent-workflow.json'), body);
  return () => loadConfig(dir);
};
assert.throws(bad('{ "ownr": "x" }'), /unknown key\(s\) ownr/, 'a typo is an error, not a silent default');
assert.throws(bad('{ "owner": 5 }'), /"owner" must be a string/);
assert.throws(bad('{ "generatedPaths": "a" }'), /"generatedPaths" must be a list/);
assert.throws(bad('{ nope'), /not valid JSON/);
assert.throws(bad('null'), /must hold one JSON object/);
assert.throws(bad('[]'), /must hold one JSON object/);
assert.throws(bad('{ "generatedPaths": [1] }'), /list of strings/);

// A project that is not the sponsors project gets a brief with none of its words in it.
setConfig(loadConfig(fx('neutral')));
const brief = buildBrief({ agent: 'codex', phase: '1', tier: 'standard', branch: 'codex/p1', pr: 1, note: '', minutes: 30, read: [] });
assert.match(brief, /`RULES\.md`/);
assert.match(brief, /`ROADMAP\.md`/);
assert.match(brief, /for Sam/);
for (const word of [/clasp/i, /workbook/i, /\bDan\b/, /WEBAPP_SOP/, /ARCHITECTURE/, /docs\/PLAN/, /AGENTS\.md/]) assert.doesNotMatch(brief, word, `brief has no ${word}`);

assert.equal(isGeneratedPath('sponsor-workbook/webapp.html'), false, 'generated paths come from the project');
assert.equal(isGeneratedPath('package-lock.json'), true);
setConfig();
console.log('config tests: passed');

// Hardening (review of PR 1)
const { parseConfig } = require('../tools/config');
const parse = body => () => parseConfig(body, 'cfg');
assert.equal(parseConfig('\uFEFF{ "owner": "Sam" }', 'cfg').owner, 'Sam', 'a byte-order mark (PowerShell, Notepad) is tolerated');
assert.throws(parse('{ "__proto__": {} }'), /unknown key/, 'inherited names are not keys');
for (const p of ['/etc/x', '../x', 'a/../../x', 'C:\\x', '']) assert.throws(parse(JSON.stringify({ agentsFile: p })), /relative path inside the project/, `agentsFile ${p}`);
assert.throws(parse('{ "sopDocs": ["../x.md"] }'), /relative path/);
assert.deepEqual(parseConfig('{ "generatedPaths": ["./dist-assets\\\\bundle.js"] }', 'cfg').generatedPaths, ['dist-assets/bundle.js'], 'entries are normalised like changed paths');
for (const t of ['Bash', 'Bash(*)', 'Bash(node:*)', 'Bash(npm run)', 'Bash(npm run x; rm -rf ~)', 'Bash(npm run `x`)', 'Bash(npm run $X)', 'Bash(npm run a,b)', 'Bash(npm run "x")', 'Bash(node a.js %PATH%)', 'Read',
  'Bash(python:*)', 'Bash(python -m pip:*)', 'Bash(python -m pytest x; rm -rf ~)', 'Bash(./gradlew:*)', 'Bash(./gradlew test --init-script x)', 'Bash(./gradlew test:*)', 'Bash(gradle test)', 'Bash(./gradlew --scan)', 'Bash(./gradlew -q)'])
  assert.throws(parse(JSON.stringify({ claudeTools: [t] })), /claudeTools entry/, `rejects ${t}`);
// pnpm and yarn: their run form, or the shorthand for a script exactly; never one of their own commands.
for (const t of ['Bash(pnpm exec)', 'Bash(pnpm dlx:*)', 'Bash(pnpm typecheck:*)', 'Bash(pnpm install)', 'Bash(yarn add)', 'Bash(pnpm publish)',
  'Bash(bun typecheck)', 'Bash(pnpm x)', 'Bash(pnpm run)', 'Bash(pnpm)'])
  assert.throws(parse(JSON.stringify({ claudeTools: [t] })), /claudeTools entry/, `rejects ${t}`);
for (const t of ['Bash(npm run test:*)', 'Bash(npm run build-page)', 'Bash(node tools/build.js)', 'Bash(pnpm run lint)', 'Bash(pnpm run test:*)', 'Bash(pnpm typecheck)', 'Bash(yarn build)', 'Bash(bun run lint)',
  'Bash(python -m pytest:*)', 'Bash(python -m ruff check:*)', 'Bash(python -m ruff format)', 'Bash(./gradlew test)', 'Bash(./gradlew simulateJava)'])
  assert.deepEqual(parseConfig(JSON.stringify({ claudeTools: [t] }), 'cfg').claudeTools, [t], `accepts ${t}`);

// generatedPaths: a file, a folder (with or without its slash) or a glob; never one that skips everything.
const { pathMatcher, matchesAny } = require('../tools/config');
assert.ok(pathMatcher('convex/_generated/')('convex/_generated/api.d.ts'));
assert.ok(pathMatcher('convex/_generated')('convex/_generated/nested/x.js'), 'a plain name is also its folder');
assert.ok(!pathMatcher('convex/_generated')('convex/_generated_extra.ts'));
assert.ok(!pathMatcher('convex/_generated/')('convex/schema.ts'));
assert.ok(pathMatcher('src/*.gen.ts')('src/a.gen.ts'));
assert.ok(!pathMatcher('src/*.gen.ts')('src/deep/a.gen.ts'), '* stays in one folder');
assert.ok(pathMatcher('**/*.gen.ts')('a.gen.ts') && pathMatcher('**/*.gen.ts')('src/deep/a.gen.ts'), '**/ is any folders, or none');
assert.ok(pathMatcher('gen/**')('gen/a/b.js'));
assert.ok(!pathMatcher('a.b')('axb'), 'a dot is a dot');
assert.ok(matchesAny(['x.js', 'convex/_generated/'], 'convex\\_generated\\server.js'), 'changed paths are normalised');
for (const g of ['*', '**', '**/*', '**/', '../gen/', '/abs/'])
  assert.throws(parse(JSON.stringify({ generatedPaths: [g] })), /generatedPaths entry/, `rejects ${g}`);
assert.deepEqual(parseConfig('{ "generatedPaths": ["convex/_generated/", "**/*.gen.ts"] }', 'cfg').generatedPaths, ['convex/_generated/', '**/*.gen.ts']);

// The reviewer takes its rules from the base branch: a branch cannot exclude its own files or its own config.
const { spawnSync } = require('node:child_process');
const git = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8' });
const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-review-'));
git(repo, 'init', '-q', '-b', 'main'); git(repo, 'config', 'user.email', 't@t'); git(repo, 'config', 'user.name', 't');
fs.writeFileSync(path.join(repo, 'agent-workflow.json'), '{ "generatedPaths": ["gen.txt"] }');
fs.writeFileSync(path.join(repo, 'a.js'), '1\n'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'base');
git(repo, 'checkout', '-qb', 'feature');
fs.writeFileSync(path.join(repo, 'agent-workflow.json'), '{ "generatedPaths": ["gen.txt", "a.js", "agent-workflow.json"] }');
fs.writeFileSync(path.join(repo, 'a.js'), '2\n'); git(repo, 'commit', '-qam', 'hide');
const out = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'agent-workflow.js'), 'review', '--with=codex', '--dry-run'], { cwd: repo, encoding: 'utf8' });
assert.ok(!/Docs\/generated-only/.test(out.stdout), 'the branch\'s own config does not hide its changes: ' + out.stdout + out.stderr);
setConfig({ generatedPaths: ['agent-workflow.json'] });
assert.equal(isGeneratedPath('agent-workflow.json'), false, 'agent-workflow.json is always reviewable');
setConfig();
console.log('config hardening tests: passed');
assert.equal(parseConfig('{ "statusChecks": "tools/status-checks.js" }', 'cfg').statusChecks, 'tools/status-checks.js');
assert.throws(() => parseConfig('{ "statusChecks": "../x.js" }', 'cfg'), /statusChecks/);

// A base branch with no agent-workflow.json: the branch's new config must not hide its own files either.
{
  const repo3 = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-review-nobase-'));
  git(repo3, 'init', '-q', '-b', 'main'); git(repo3, 'config', 'user.email', 't@t'); git(repo3, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(repo3, 'a.js'), '1\n'); git(repo3, 'add', '-A'); git(repo3, 'commit', '-qm', 'base');
  git(repo3, 'checkout', '-qb', 'feature');
  fs.writeFileSync(path.join(repo3, 'agent-workflow.json'), '{ "generatedPaths": ["a.js"] }');
  fs.writeFileSync(path.join(repo3, 'a.js'), '2\n'); git(repo3, 'add', '-A'); git(repo3, 'commit', '-qm', 'hide');
  const out3 = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'agent-workflow.js'), 'review', '--with=codex', '--dry-run'], { cwd: repo3, encoding: 'utf8' });
  assert.match(out3.stdout, /Included files \(2\): a\.js, agent-workflow\.json/, 'with no config on the base, defaults apply: ' + out3.stdout + out3.stderr);
}
console.log('config base-default tests: passed');

// baseBranch: the branch PRs merge into, for repos still on master; a plain branch name only (it reaches git and gh).
assert.equal(DEFAULTS.baseBranch, 'main');
for (const b of ['master', 'release/2026', 'dev_1.x']) assert.equal(parseConfig(JSON.stringify({ baseBranch: b }), 'cfg').baseBranch, b, `accepts ${b}`);
for (const b of ['', '-x', 'a..b', 'a b', '/x', 'x/', 'a//b', 'main;rm', 'origin/main~1']) assert.throws(parse(JSON.stringify({ baseBranch: b })), /"baseBranch" must be a plain branch name/, `rejects ${b}`);
{
  // The reviewer's default base is that branch: a repo on master needs no --base.
  const repo4 = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-review-master-'));
  git(repo4, 'init', '-q', '-b', 'master'); git(repo4, 'config', 'user.email', 't@t'); git(repo4, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(repo4, 'agent-workflow.json'), '{ "baseBranch": "master" }');
  fs.writeFileSync(path.join(repo4, 'a.js'), '1\n'); git(repo4, 'add', '-A'); git(repo4, 'commit', '-qm', 'base');
  git(repo4, 'checkout', '-qb', 'claude/x');
  fs.writeFileSync(path.join(repo4, 'a.js'), '2\n'); git(repo4, 'add', '-A'); git(repo4, 'commit', '-qm', 'change');
  const out4 = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'agent-workflow.js'), 'review', '--with=codex', '--dry-run'], { cwd: repo4, encoding: 'utf8' });
  assert.match(out4.stdout, /Base: master\b/, 'review defaults to the baseBranch setting: ' + out4.stdout + out4.stderr);
  assert.match(out4.stdout, /Included files \(1\): a\.js/);
}
// No tool names main itself: every use goes through the setting.
for (const f of fs.readdirSync(path.join(__dirname, '..', 'tools')).filter(f => f.endsWith('.js') && f !== 'config.js')) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'tools', f), 'utf8');
  assert.doesNotMatch(src, /origin\/main\b|'main'|base=main/, `${f} hard-codes main; use config().baseBranch`);
}
console.log('config baseBranch tests: passed');

// pythonExtras: extras' names only.
assert.deepEqual(parseConfig('{ "pythonExtras": ["dev", "dashboard"] }', 'cfg').pythonExtras, ['dev', 'dashboard']);
assert.throws(() => parseConfig('{ "pythonExtras": ["dev] -r http://x"] }', 'cfg'), /an extra's name/);
