// tools/gate.js: the merge decision (pure), and the CLI end to end in a scratch repository with a local origin.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { rulesBlock, ownerFiles, isBump, ciState, decide, EXIT } = require('../tools/gate');
const { BEGIN, END, block } = require('../tools/rules');
const { parseVerdict, buildPrompt, VERDICT_INSTRUCTION } = require('../tools/review-diff');
const { parseConfig } = require('../tools/config');

// Owner paths: built in, plus the project's own.
assert.deepEqual(ownerFiles(['.github/workflows/ci.yml', 'src/a.js', 'public/CNAME', 'agent-workflow.json', '.env.local', 'app/.env', '.claude/settings.json']),
  ['.github/workflows/ci.yml', 'public/CNAME', 'agent-workflow.json', '.env.local', 'app/.env', '.claude/settings.json']);
assert.deepEqual(ownerFiles(['convex/schema.ts', 'convex/x.ts', 'docs/a.md'], ['convex/schema.ts', 'convex/auth*.ts']), ['convex/schema.ts']);
assert.deepEqual(ownerFiles(['.github/copilot-instructions.md', 'src/env.js']), [], 'only the listed paths');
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

assert.equal(gate('--tier', 'high-risk', '--review', 'clear').status, EXIT.owner);
assert.equal(gate('--tier', 'nope').status, 2);
// The Gradle wrapper runs on every build: a change to it stops for the owner.
assert.deepEqual(ownerFiles(['gradle/wrapper/gradle-wrapper.jar', 'gradle/wrapper/gradle-wrapper.properties', 'gradlew', 'gradlew.bat', 'build.gradle', 'src/main/java/Robot.java', 'robot/gradlew', 'robot/gradle/wrapper/gradle-wrapper.properties']),
  ['gradle/wrapper/gradle-wrapper.jar', 'gradle/wrapper/gradle-wrapper.properties', 'gradlew', 'gradlew.bat', 'robot/gradlew', 'robot/gradle/wrapper/gradle-wrapper.properties'], 'in a subfolder too');
console.log('gate tests: passed');
