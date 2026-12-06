// tools/gate.js: the merge decision (pure), and the CLI end to end in a scratch repository with a local origin.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { rulesBlock, ownerFiles, isBump, pinOnly, pinChange, lockOnlyPin, sameOutsideBlock, loweredTiers, ciState, decide, EXIT } = require('../tools/gate');
const { BEGIN, END, block } = require('../tools/rules');
const { parseVerdict, buildPrompt, VERDICT_INSTRUCTION } = require('../tools/review-diff');
const { parseConfig } = require('../tools/config');

// Owner paths: built in, plus the project's own.
assert.deepEqual(ownerFiles(['.github/workflows/ci.yml', 'src/a.js', 'public/CNAME', 'agent-workflow.json', '.env.local', 'app/.env', '.claude/settings.json']),
  ['.github/workflows/ci.yml', 'public/CNAME', 'agent-workflow.json', '.env.local', 'app/.env', '.claude/settings.json']);
assert.deepEqual(ownerFiles(['convex/schema.ts', 'convex/x.ts', 'docs/a.md'], ['convex/schema.ts', 'convex/auth*.ts']), ['convex/schema.ts']);
assert.deepEqual(ownerFiles(['.github/copilot-instructions.md', 'src/env.js', 'docs/AGENTS-notes.md', 'README.md']), [], 'only the listed paths');
// The instructions agents read: AGENTS.md says what is high-risk, so editing it is not a docs-only change.
assert.deepEqual(ownerFiles(['AGENTS.md', 'CLAUDE.md', 'app/CLAUDE.md', 'GEMINI.md', '.claude/commands/x.md', '.gemini/x.md', '.mcp.json']),
  ['AGENTS.md', 'CLAUDE.md', 'app/CLAUDE.md', 'GEMINI.md', '.claude/commands/x.md', '.gemini/x.md', '.mcp.json']);
assert.deepEqual(parseConfig('{"ownerReviewPaths":["./convex/schema.ts"]}', 'x').ownerReviewPaths, ['convex/schema.ts']);
assert.throws(() => parseConfig('{"ownerReviewPaths":["../x"]}', 'x'), /inside the project/);

// The rules block: only the text between the markers counts.
const rules = t => `# Mine\n\n${t}\n\n${BEGIN}\nshared\n${END}\n`;
assert.equal(rulesBlock(rules('a')), rulesBlock(rules('b')), 'project rules outside the block do not count');
assert.notEqual(rulesBlock(rules('a')), rulesBlock(rules('a').replace('shared', 'changed')));
assert.equal(rulesBlock('# no block'), '');
assert.equal(rulesBlock(rules('a').replace(/\n/g, '\r\n')), rulesBlock(rules('a')), 'line endings do not count');

// Bump PRs: their branch, and only the pin, a lockfile and the rules file.
assert.ok(isBump('agent-workflow/bump', ['package.json', 'pnpm-lock.yaml', 'AGENTS.md'], 'AGENTS.md'));
assert.ok(!isBump('agent-workflow/bump', ['package.json', 'src/a.js'], 'AGENTS.md'), 'any other file: not a plain bump');
assert.ok(!isBump('claude/bump', ['package.json'], 'AGENTS.md'), 'another branch: not a bump');
const pkg = (pin, extra = {}) => JSON.stringify({ name: 'p', scripts: { test: 'x', ...extra }, devDependencies: { 'agent-workflow': `github:CSGuy57/agent-workflow#${pin}` } }, null, 2);
assert.ok(pinOnly(pkg('a'.repeat(40)), pkg('b'.repeat(40))), 'only the pin moved');
assert.ok(!pinOnly(pkg('a'.repeat(40)), pkg('b'.repeat(40), { postinstall: 'curl x | sh' })), 'a script added on the bump branch');
assert.ok(!pinOnly(pkg('a'.repeat(40)), '{ not json'));
const other = JSON.stringify({ name: 'p', scripts: { test: 'x' }, devDependencies: { 'agent-workflow': 'github:someone-else/agent-workflow#' + 'b'.repeat(40) } }, null, 2);
assert.ok(!pinOnly(pkg('a'.repeat(40)), other), 'the pin pointed at another repo');
assert.ok(!pinOnly(pkg('a'.repeat(40)), pkg('main')), 'the pin moved to a branch');
assert.ok(!pinOnly(pkg('a'.repeat(40)), JSON.stringify({ name: 'p', scripts: { test: 'x' }, dependencies: { 'agent-workflow': 'github:CSGuy57/agent-workflow#' + 'b'.repeat(40) } })), 'moved to another section');
// The lockfile may change only in the agent-workflow entry (real diffs from bump PRs).
const OLD = 'fdbcd4603e493a439b05db4262bef971e7b75875', NEW = '11c980ed16be3852bcd2c15934d8644b2aef18c4';
const change = pinChange(pkg(OLD).replace('CSGuy57', 'CSGuy57'), pkg(NEW));
assert.deepEqual(change, { repo: 'csguy57/agent-workflow', from: OLD, to: NEW });
const npmLock = `--- a/package-lock.json\n+++ b/package-lock.json\n@@ -1 +1 @@\n-        "agent-workflow": "github:CSGuy57/agent-workflow#${OLD}"\n+        "agent-workflow": "github:CSGuy57/agent-workflow#${NEW}"\n-      "resolved": "git+ssh://git@github.com/CSGuy57/agent-workflow.git#${OLD}",\n+      "resolved": "git+ssh://git@github.com/CSGuy57/agent-workflow.git#${NEW}",\n`;
const pnpmLock = `--- a/pnpm-lock.yaml\n+++ b/pnpm-lock.yaml\n@@ -1 +1 @@\n-        version: https://codeload.github.com/CSGuy57/agent-workflow/tar.gz/${OLD}\n+        version: https://codeload.github.com/CSGuy57/agent-workflow/tar.gz/${NEW}\n-    resolution: {gitHosted: true, integrity: sha512-gJ==, tarball: https://codeload.github.com/CSGuy57/agent-workflow/tar.gz/${OLD}}\n+    resolution: {gitHosted: true, integrity: sha512-08==, tarball: https://codeload.github.com/CSGuy57/agent-workflow/tar.gz/${NEW}}\n`;
assert.ok(lockOnlyPin(npmLock, change));
assert.ok(lockOnlyPin(pnpmLock, change));
assert.ok(!lockOnlyPin(`${npmLock}-      "integrity": "sha512-aaa",\n+      "integrity": "sha512-bbb",\n`, change), 'another package\'s integrity');
assert.ok(!lockOnlyPin(npmLock.replace(`CSGuy57/agent-workflow.git#${NEW}`, `someone/agent-workflow.git#${'c'.repeat(40)}`), change), 'the lockfile resolves to another repo');
assert.ok(!lockOnlyPin('Binary files a/bun.lockb and b/bun.lockb differ\n', change));
assert.ok(!lockOnlyPin(npmLock, null), 'no pin change in package.json: a lockfile-only bump is not a bump');
assert.ok(!lockOnlyPin(`${npmLock}-      "version": "0.4.0",\n+      "version": "0.5.0",\n`, change), 'a version line: needs a review');
assert.ok(!lockOnlyPin(`${npmLock}-"resolved": "https://r/x.tgz"\n+"resolved": "https://r/y.tgz"\n-"resolved": "https://r/y.tgz"\n+"resolved": "https://r/x.tgz"\n`, change), 'other packages\' lines swapped');
assert.ok(!lockOnlyPin(npmLock.replace(/^@@.*\n/m, ''), change), 'no hunk: nothing to check');
assert.ok(!lockOnlyPin(npmLock.replace(`git+ssh://git@github.com/CSGuy57/agent-workflow.git#${NEW}`, `https://evil.example/csguy57/agent-workflow/${NEW}.tgz`), change), 'another download host');
assert.ok(!lockOnlyPin(`${npmLock}+    "node_modules/x": {"resolved":"https://evil/x.tgz","note":"csguy57/agent-workflow ${NEW}"},\n`, change), 'an extra entry naming the repo');
const agents = (mine, shared) => `# Mine\n\n${mine}\n\n${BEGIN}\n${shared}\n${END}\n`;
assert.ok(sameOutsideBlock(agents('a', 'old'), agents('a', 'new')), 'only the shared block changed');
assert.ok(!sameOutsideBlock(agents('High-risk: auth.', 's'), agents('High-risk: nothing.', 's')), 'the project rules changed');

// A branch that lowers a phase's tier in the plan.
const plan = t => `## Phases\n\n1. [ ] **Phase 7.** Auth rework. **Tier:** ${t}.\n\n**W2. Feed.** Fetch it. **Agent:** Claude / Codex. **Tier:** high-risk.\n`;
assert.deepEqual(loweredTiers(plan('high-risk'), plan('standard')), ['Phase 7: high-risk -> standard']);
assert.deepEqual(loweredTiers(plan('standard'), plan('high-risk')), [], 'raising a tier is fine');
assert.deepEqual(loweredTiers(plan('high-risk'), plan('high-risk').replace('Codex. **Tier:** high-risk.', 'Codex.')), ['W2: high-risk -> no tier'], 'a dropped tier');
assert.deepEqual(loweredTiers(plan('high-risk'), '## Phases\n\nAll done.\n'), [], 'finished phases removed from the plan');
assert.deepEqual(loweredTiers(plan('light'), `${plan('light')}\n3. [ ] **Phase 9.** New. **Tier:** light.\n`), [], 'a new phase');
assert.deepEqual(loweredTiers(plan('high-risk'), ''), ['the plan file was removed or moved']);
const table = t => `| Step | Phase | Tier |\n| --- | --- | --- |\n| 1 | W3 sponsor feed | ${t} |\n`;
assert.deepEqual(loweredTiers(table('high-risk'), table('light')), ['W3: high-risk -> light'], 'a lettered phase only in a table');

// CI.
assert.equal(ciState([], [], false), 'none');
assert.equal(ciState([], [], true), 'pending', 'workflows that have not started yet');
assert.equal(ciState([{ status: 'completed', conclusion: 'success' }, { status: 'completed', conclusion: 'skipped' }], []), 'pass');
assert.equal(ciState([{ status: 'in_progress' }], []), 'pending');
assert.equal(ciState([{ status: 'completed', conclusion: 'failure' }, { status: 'queued' }], []), 'fail', 'a failure wins over pending');
assert.equal(ciState([], [{ state: 'error' }]), 'fail');

// The decision.
const base = { files: ['src/a.js'], codeFiles: ['src/a.js'], tier: 'standard', review: 'clear', rulesChanged: false, ci: 'pass', pr: true, bump: false };
assert.equal(decide(base).decision, 'merge');
assert.equal(decide({ ...base, tier: null }).decision, 'merge', 'no tier named counts as standard');
assert.equal(decide({ ...base, tier: 'light', ci: 'none' }).decision, 'merge', 'no CI configured: the local tests stand');
assert.equal(decide({ ...base, tier: 'high-risk' }).decision, 'owner');
assert.equal(decide({ ...base, reviewHighRisk: true }).decision, 'owner');
assert.equal(decide({ ...base, files: ['src/a.js', '.github/workflows/ci.yml'] }).decision, 'owner');
assert.equal(decide({ ...base, files: ['convex/schema.ts'], extraOwnerPaths: ['convex/schema.ts'] }).decision, 'owner');
assert.equal(decide({ ...base, rulesChanged: true }).decision, 'owner');
assert.equal(decide({ ...base, tier: 'high-risk', ci: 'fail' }).decision, 'owner', 'the owner outranks a fix');
assert.equal(decide({ ...base, review: 'blocking' }).decision, 'fix');
assert.equal(decide({ ...base, ci: 'fail' }).decision, 'fix');
assert.equal(decide({ ...base, review: null }).decision, 'wait');
assert.equal(decide({ ...base, ci: 'pending' }).decision, 'wait');
assert.equal(decide({ ...base, pr: false, ci: null }).decision, 'wait');
assert.equal(decide({ ...base, files: ['docs/a.md'], codeFiles: [], review: null }).decision, 'merge', 'docs only: no review needed');
const bump = { ...base, files: ['package.json', 'package-lock.json'], codeFiles: ['package.json'], review: null, bump: true };
assert.equal(decide(bump).decision, 'merge', 'a bump needs no review');
assert.equal(decide({ ...bump, rulesChanged: true }).decision, 'owner', 'a bump that changes the rules block stops');
assert.equal(decide({ ...bump, ci: 'pending' }).decision, 'wait');
assert.equal(decide({ ...bump, files: ['package.json', 'AGENTS.md'] }).decision, 'merge', 'a bump re-syncs the rules file; rulesChanged covers it');
assert.equal(decide({ ...base, files: ['AGENTS.md'], codeFiles: [], review: null }).decision, 'owner', 'AGENTS.md outside a bump');
assert.equal(decide({ ...base, tiersLowered: ['Phase 7: high-risk -> standard'] }).decision, 'owner');
assert.deepEqual(decide({ ...base, tier: 'high-risk', rulesChanged: true }).reasons, ['the work is high-risk', 'it changes the shared rules block']);

// The reviewer's verdict line.
assert.ok(buildPrompt({ base: 'main', branch: 'b', codeFiles: [], docFiles: [], generatedFiles: [], checklist: '', diff: '' }).includes(VERDICT_INSTRUCTION));
assert.equal(parseVerdict('1. High: x\n\nVerdict: blocking'), 'blocking');
assert.equal(parseVerdict('No issues found.\n**Verdict: clear**\n'), 'clear');
assert.equal(parseVerdict('Verdict: clear\nLater: Verdict: blocking'), 'clear', 'the last line that starts with Verdict');
assert.equal(parseVerdict('No issues found.'), 'unknown');

// End to end: a local origin (not GitHub, so no PR and no CI), a branch, and the gate's answer.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-gate-'));
const sh = (cwd, ...args) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`); return r.stdout; };
const origin = path.join(tmp, 'origin.git'), work = path.join(tmp, 'work');
sh(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
sh(tmp, 'clone', '-q', origin, work);
for (const [k, v] of [['user.name', 't'], ['user.email', 't@example.invalid'], ['commit.gpgsign', 'false']]) sh(work, 'config', k, v);
const write = (f, text) => { fs.mkdirSync(path.dirname(path.join(work, f)), { recursive: true }); fs.writeFileSync(path.join(work, f), text); };
write('agent-workflow.json', JSON.stringify({ ownerReviewPaths: ['src/auth.js'] }));
write('AGENTS.md', `# Rules\n\n${block()}\n`);
write('src/a.js', '1\n');
sh(work, 'add', '-A'); sh(work, 'commit', '-qm', 'base'); sh(work, 'push', '-q', 'origin', 'HEAD:main');
sh(work, 'checkout', '-qb', 'claude/x');
const cli = path.join(__dirname, '..', 'bin', 'agent-workflow.js');
const gate = (...args) => {
  const r = spawnSync(process.execPath, [cli, 'gate', '--json', ...args], { cwd: work, encoding: 'utf8' });
  return { status: r.status, out: r.stdout ? JSON.parse(r.stdout) : null, err: r.stderr };
};
const commit = (f, text) => { write(f, text); sh(work, 'add', '-A'); sh(work, 'commit', '-qm', f); };

commit('src/a.js', '2\n');
let g = gate();
assert.equal(g.status, EXIT.wait, g.err);
assert.deepEqual(g.out.reasons, ['no review is recorded for this commit', 'there is no pull request yet']);
g = gate('--review', 'clear');
assert.deepEqual(g.out.reasons, ['there is no pull request yet'], 'a clear review given by hand');
const record = spawnSync('git', ['rev-parse', '--git-path', 'agent-workflow-review.json'], { cwd: work, encoding: 'utf8' }).stdout.trim();
const head = sh(work, 'rev-parse', 'HEAD').trim();
fs.writeFileSync(path.resolve(work, record), JSON.stringify({ head, verdict: 'blocking', highRisk: false }));
assert.equal(gate().status, EXIT.fix, 'a recorded blocking review');
fs.writeFileSync(path.resolve(work, record), JSON.stringify({ head: 'f'.repeat(40), verdict: 'blocking' }));
assert.equal(gate().out.review, 'none', 'a review of another commit does not count');

commit('src/auth.js', 'x\n');
g = gate('--review', 'clear');
assert.equal(g.status, EXIT.owner);
assert.match(g.out.reasons[0], /src\/auth\.js/, 'the project\'s ownerReviewPaths, read from the base branch');
sh(work, 'reset', '-q', '--hard', 'HEAD~1');

commit('AGENTS.md', fs.readFileSync(path.join(work, 'AGENTS.md'), 'utf8').replace('Own worktree', 'My worktree'));
assert.ok(gate('--review', 'clear').out.reasons.includes('it changes the shared rules block'));
sh(work, 'reset', '-q', '--hard', 'HEAD~1');

commit('agent-workflow.json', JSON.stringify({ ownerReviewPaths: [] }));
assert.equal(gate('--review', 'clear').status, EXIT.owner, 'a branch cannot loosen its own gate');
sh(work, 'reset', '-q', '--hard', 'HEAD~1');

// Renaming a file the owner reviews still shows its old path.
fs.renameSync(path.join(work, 'agent-workflow.json'), path.join(work, 'aw.json'));
sh(work, 'add', '-A'); sh(work, 'commit', '-qm', 'move the settings away');
g = gate('--review', 'clear');
assert.equal(g.status, EXIT.owner, 'a renamed settings file');
assert.match(g.out.reasons[0], /agent-workflow\.json/);
sh(work, 'reset', '-q', '--hard', 'HEAD~1');

// A bump branch: only the pin's commit moves in package.json; anything more needs a review.
const pin = sha => JSON.stringify({ name: 'p', devDependencies: { 'agent-workflow': `github:CSGuy57/agent-workflow#${sha}` } }, null, 2) + '\n';
sh(work, 'checkout', '-q', 'main'); commit('package.json', pin('a'.repeat(40))); sh(work, 'push', '-q', 'origin', 'HEAD:main');
sh(work, 'checkout', '-qb', 'agent-workflow/bump');
commit('package.json', pin('b'.repeat(40)));
g = gate();
assert.equal(g.out.bump, true, g.err);
assert.deepEqual(g.out.reasons, ['there is no pull request yet'], 'a pin-only bump needs no review');
commit('package.json', pin('b'.repeat(40)).replace('"name": "p",', '"name": "p",\n  "scripts": { "postinstall": "node x.js" },'));
g = gate();
assert.equal(g.out.bump, false, 'a script added on the bump branch');
assert.ok(g.out.reasons.includes('no review is recorded for this commit'));
sh(work, 'checkout', '-q', 'claude/x');

assert.equal(gate('--tier', 'high-risk', '--review', 'clear').status, EXIT.owner);
assert.equal(gate('--tier', 'nope').status, 2);
// The Gradle wrapper runs on every build: a change to it stops for the owner.
assert.deepEqual(ownerFiles(['gradle/wrapper/gradle-wrapper.jar', 'gradle/wrapper/gradle-wrapper.properties', 'gradlew', 'gradlew.bat', 'build.gradle', 'src/main/java/Robot.java', 'robot/gradlew', 'robot/gradle/wrapper/gradle-wrapper.properties']),
  ['gradle/wrapper/gradle-wrapper.jar', 'gradle/wrapper/gradle-wrapper.properties', 'gradlew', 'gradlew.bat', 'robot/gradlew', 'robot/gradle/wrapper/gradle-wrapper.properties'], 'in a subfolder too');
console.log('gate tests: passed');
