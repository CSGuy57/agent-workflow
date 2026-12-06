const { setConfig, loadConfig } = require('../tools/config');
setConfig(loadConfig(require('node:path').join(__dirname, 'fixtures', 'project')));
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  MAX_DIFF_BYTES,
  isGeneratedPath,
  isDocPath,
  classifyFiles,
  pickReviewer,
  fallbackReviewer,
  extractChecklist,
  isCopilotCreditItem,
  summarizeCopilotCredits,
  parseArgs,
  buildPrompt,
  buildCliInvocation,
  GEMINI_MODELS,
  GEMINI_MAX_TURNS,
  reviewModel,
  CODEX_MODELS,
  CLAUDE_REVIEW_MODEL,
  CLAUDE_REVIEW_USD,
  reviewerEnv,
  runReviewer
} = require('../tools/review-diff');
const os = require('node:os');

let n = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); n++; };
const eq = (a, b, msg) => { assert.deepStrictEqual(a, b, msg); n++; };
const throws = (fn, re, msg) => { assert.throws(fn, re, msg); n++; };

// Path classification
ok(isGeneratedPath('sponsor-workbook/webapp.html'), 'webapp.html is generated');
ok(isGeneratedPath('sponsor-workbook\\shared_generated.gs'), 'backslash shared_generated.gs is generated');
ok(isGeneratedPath('student-portal/Shared.gs'), 'Shared.gs is generated');
ok(isGeneratedPath('package-lock.json'), 'package-lock.json is generated');
ok(isGeneratedPath('pnpm-lock.yaml') && isGeneratedPath('yarn.lock') && isGeneratedPath('bun.lockb'), 'every package manager\'s lockfile is generated');
setConfig({ generatedPaths: ['convex/_generated/', 'src/**/*.gen.ts'] });
ok(isGeneratedPath('convex/_generated/api.d.ts') && isGeneratedPath('convex/_generated/new-file.js'), 'a folder entry covers new files in it');
ok(isGeneratedPath('src/a/b/c.gen.ts'), 'a glob entry');
ok(!isGeneratedPath('convex/schema.ts') && !isGeneratedPath('src/a.ts'), 'only what the entries name');
ok(!isGeneratedPath('agent-workflow.json'), 'the config is always reviewed');
ok(isGeneratedPath('.gradle/8.5/x.bin') && isGeneratedPath('src/pkg/__pycache__/a.cpython-312.pyc') && isGeneratedPath('src/x.egg-info/PKG-INFO') && isGeneratedPath('sub/.gradle/x') && isGeneratedPath('pkg/.venv/lib/x.py'), 'Python and Gradle build output, nested too');
ok(!isGeneratedPath('gradle/wrapper/gradle-wrapper.jar') && !isGeneratedPath('gradle/wrapper/gradle-wrapper.properties'), 'the Gradle wrapper runs on every build: reviewed');
ok(!isGeneratedPath('build.gradle') && !isGeneratedPath('src/main/java/frc/robot/Robot.java') && !isGeneratedPath('pyproject.toml'), 'their sources are reviewed');
ok(isGeneratedPath('package-lock.json') && isGeneratedPath('pnpm-lock.yaml'), 'lockfiles stay skipped when generatedPaths replaces the default list');
setConfig(loadConfig(path.join(__dirname, 'fixtures', 'project')));
ok(isGeneratedPath('dist/bundle.js'), 'dist/ is generated');
ok(isGeneratedPath('build/app.css'), 'build/ is generated');
ok(isGeneratedPath('assets/logo.svg'), 'svg is generated');
ok(isGeneratedPath('vendor/lib.min.js'), 'min.js is generated');
ok(!isGeneratedPath('tools/review-diff.js'), 'review-diff.js is code');

ok(isDocPath('AGENTS.md'), 'AGENTS.md is doc');
ok(isDocPath('docs/PLAN.md'), 'docs/PLAN.md is doc');
ok(isDocPath('.gitattributes'), '.gitattributes is doc');
ok(!isDocPath('tests/review.test.js'), 'test file is code');

eq(
  classifyFiles([
    'AGENTS.md',
    'docs/PLAN.md',
    'sponsor-workbook/webapp.html',
    'sponsor-workbook/sponsor_save.gs',
    'docs/generated.svg'
  ]),
  {
    codeFiles: ['sponsor-workbook/sponsor_save.gs'],
    docFiles: ['AGENTS.md', 'docs/PLAN.md'],
    generatedFiles: ['sponsor-workbook/webapp.html', 'docs/generated.svg']
  },
  'classifyFiles separates generated > doc > code'
);

// Reviewer selection
eq(pickReviewer('antigravity/phase-73'), 'claude', 'antigravity/* picks claude');
eq(pickReviewer('claude/x', 'gemini'), 'gemini', 'gemini can be named');
eq(fallbackReviewer('gemini', 'claude/x', { timedOut: true }), 'codex', 'a hung Gemini falls back to Codex');
eq(fallbackReviewer('gemini', 'codex/x', { status: 1, stderr: 'RESOURCE_EXHAUSTED (code 429)' }), 'claude', "Codex's branches fall back to Claude");
eq(fallbackReviewer('gemini', 'claude/x', { status: 1, stderr: 'Your project has exceeded its monthly spending cap.' }), 'codex', 'spend cap');
eq(fallbackReviewer('gemini', 'claude/x', { status: 1, stderr: 'invalid argument' }), null, 'another failure does not');
eq(fallbackReviewer('gemini', 'claude/x', { status: 0, stdout: 'The quota check looks fine.' }), null, 'a good review never does');
eq(fallbackReviewer('codex', 'claude/x', { status: 1, stdout: '{"type":"turn.failed","error":{"message":"Your workspace is out of credits."}}' }), 'gemini', 'a spent Codex falls back to Gemini');
eq(fallbackReviewer('codex', 'claude/x', { timedOut: true }), 'gemini', 'a hung Codex falls back to Gemini');
eq(fallbackReviewer('claude', 'codex/x', { status: 1, stdout: 'Error: Reached max budget ($1)' }), 'gemini', "Claude at its spend cap falls back to Gemini");
// Claude's code when Codex and Gemini are both spent: a capped Sonnet review as the last resort (Dan, 2026-12-05).
const spentGemini = { status: 1, stderr: 'RESOURCE_EXHAUSTED' };
eq(fallbackReviewer('gemini', 'claude/x', spentGemini, ['codex', 'gemini']), 'claude', 'claude/*: Codex, Gemini, then Claude');
eq(fallbackReviewer('claude', 'claude/x', { timedOut: true }, ['codex', 'gemini', 'claude']), null, 'then nobody');
eq(fallbackReviewer('gemini', 'codex/x', spentGemini, ['claude', 'gemini']), null, 'codex/*: never Codex itself');
eq(fallbackReviewer('gemini', 'antigravity/x', spentGemini, ['claude', 'gemini']), 'codex', 'antigravity/*: Codex third');
eq(fallbackReviewer('claude', 'antigravity/x', { status: 1, stderr: 'invalid argument' }), null, 'another Claude failure does not');
eq(buildCliInvocation('codex', null, 'linux').args.join(' '), 'exec --sandbox read-only -', 'codex reviews read-only, prompt on stdin');
eq(buildCliInvocation('codex', 'gpt-6.2-astra', 'linux', { highRisk: true }).args.join(' '),
  'exec --sandbox read-only -m gpt-6.2-astra -c model_reasoning_effort=high -', 'high-risk Codex reviews at high effort');
eq(pickReviewer('claude/fix-save'), 'codex', "claude/* picks codex (Codex reviews Claude's code first)");
eq(pickReviewer('codex/kiosk-handoff'), 'claude', 'codex/* picks claude');
eq(pickReviewer('main'), null, 'unknown branch returns null');
eq(pickReviewer('feature/foo', 'gemini'), 'gemini', 'explicit overrides branch');
throws(() => pickReviewer('antigravity/x', 'copilot'), /Invalid reviewer/, 'rejects invalid explicit reviewer');

// Checklist extraction (real AGENTS.md and EOF section)
const agentsMd = fs.readFileSync(path.join(__dirname, 'fixtures', 'project', 'AGENTS.md'), 'utf8');
const checklist = extractChecklist(agentsMd);
ok(checklist.includes('tests/save.test.js'), 'extracts PR Review Checklist from AGENTS.md');
ok(!checklist.includes('## Workflow'), 'stops before next heading');
eq(
  extractChecklist('# Title\n\n## PR Review Checklist\n- [ ] Item at EOF\n'),
  '- [ ] Item at EOF',
  'extracts checklist when at end of file'
);

// Copilot credit summarization
const underBudget = summarizeCopilotCredits({
  usageItems: [
    { sku: 'copilot_ai_credit', quantity: 150, netAmount: 0 },
    { sku: 'Actions Linux', quantity: 500, netAmount: 0 }
  ]
});
eq(underBudget.used, 150, 'sums copilot_ai_credit only');
eq(underBudget.remaining, 1350, 'computes remaining credits');
ok(underBudget.canRequest('lite'), 'under budget allows lite');
ok(underBudget.canRequest('balanced'), 'under budget allows balanced');

const nearBudget = summarizeCopilotCredits({
  usageItems: [{ sku: 'copilot_ai_credit', quantity: 1400, netAmount: 0 }]
});
ok(nearBudget.canRequest('lite'), '100 remaining allows lite (>= 35)');
ok(!nearBudget.canRequest('balanced'), '100 remaining blocks balanced (< 180)');

const exhausted = summarizeCopilotCredits({
  usageItems: [
    { sku: 'copilot_ai_credit', quantity: 492.668917, netAmount: 0 },
    { sku: 'copilot_ai_credit', quantity: 844.3593525, netAmount: 0 },
    { sku: 'copilot_ai_credit', quantity: 288.0267325, netAmount: 2.880267325 },
    { sku: 'copilot_ai_credit', quantity: 334.766750499, netAmount: 1.717950199 }
  ]
});
eq(exhausted.remaining, 0, 'clamps remaining at 0 when overage occurred');
ok(exhausted.netOverage > 4, 'tracks net overage');
ok(!exhausted.canRequest('lite'), 'exhausted budget blocks lite');
ok(!exhausted.canRequest('balanced'), 'exhausted budget blocks balanced');

// Live GitHub REST billing API formats (/usage and /usage/summary)
const liveUsage = summarizeCopilotCredits({
  usageItems: [
    { product: 'copilot', sku: 'Copilot AI Credits', quantity: 492.668917, unitType: 'AICredits', netAmount: 0.0 },
    { product: 'copilot', sku: 'Copilot AI Credits', quantity: 844.3593525, unitType: 'AICredits', netAmount: 0.0 },
    { product: 'copilot', sku: 'Copilot AI Credits', quantity: 334.766750499, unitType: 'AICredits', netAmount: 1.717950199 },
    { product: 'copilot', sku: 'Copilot AI Credits', quantity: 288.0267325, unitType: 'AICredits', netAmount: 2.880267325 },
    { product: 'copilot', sku: 'Copilot Pro', quantity: 1, unitType: 'UserMonths', netAmount: 10.0 }
  ]
});
ok(Math.abs(liveUsage.used - 1959.821752499) < 1e-6, 'matches live /usage Copilot AI Credits and ignores seat SKU');
eq(liveUsage.remaining, 0, 'live /usage remaining is 0');
ok(Math.abs(liveUsage.netOverage - 4.598217524) < 1e-6, 'live /usage sums net overage');
ok(!liveUsage.canRequest('lite'), 'live /usage exhausted blocks lite');

const liveSummary = summarizeCopilotCredits({
  usageItems: [
    { product: 'Copilot', sku: 'copilot_ai_unit', grossQuantity: 1959.821752499, unitType: 'ai-units', netAmount: 4.598217524 }
  ]
});
ok(Math.abs(liveSummary.used - 1959.821752499) < 1e-6, 'matches live /usage/summary copilot_ai_unit');
ok(!isCopilotCreditItem({ product: 'copilot', sku: 'Copilot Pro', unitType: 'UserMonths' }), 'ignores non-credit Copilot SKUs');

// Argument parsing
eq(parseArgs(['--with=gemini', '--dry-run']), {
  with: 'gemini',
  base: null,
  model: null,
  copilot: null,
  pr: null,
  creditsLimit: 1500,
  checkCredits: false,
  dryRun: true,
  includeDocs: false,
  post: false,
  highRisk: false,
  printPrompt: false,
  help: false
}, 'parses --with=gemini and --dry-run');

const parsedAll = parseArgs([
  '--with', 'claude',
  '--base', 'origin/main',
  '--model=claude-sonnet-4-6',
  '--copilot=balanced',
  '--pr=7',
  '--credits-limit=2000',
  '--include-docs',
  '--post'
]);
eq(parsedAll.with, 'claude', 'parses spaced --with');
eq(parsedAll.base, 'origin/main', 'parses spaced --base');
eq(parsedAll.model, 'claude-sonnet-4-6', 'parses --model');
eq(parsedAll.copilot, 'balanced', 'parses --copilot=balanced');
eq(parsedAll.pr, 7, 'parses --pr');
eq(parsedAll.creditsLimit, 2000, 'parses --credits-limit');
ok(parsedAll.includeDocs && parsedAll.post, 'parses boolean flags');
eq(parseArgs(['--copilot']).copilot, 'lite', '--copilot defaults to lite');
ok(parseArgs(['--check-credits']).checkCredits, 'parses --check-credits');

throws(() => parseArgs(['--copilot=max']), /Invalid --copilot/, 'rejects --copilot=max');
throws(() => parseArgs(['--model=bad model!']), /Invalid --model/, 'rejects unsafe --model');
throws(() => parseArgs(['--bogus']), /Unknown argument/, 'rejects unknown flag');

// Prompt building & truncation
const bigDiff = 'a'.repeat(MAX_DIFF_BYTES + 500);
const prompt = buildPrompt({
  base: 'main',
  branch: 'antigravity/test',
  codeFiles: ['tools/review-diff.js'],
  docFiles: ['AGENTS.md'],
  generatedFiles: ['sponsor-workbook/webapp.html'],
  checklist: '- [ ] Check tests',
  diff: bigDiff
});
ok(prompt.includes('tools/review-diff.js'), 'prompt lists code files');
ok(prompt.includes('Skipped generated files (1): sponsor-workbook/webapp.html'), 'prompt notes skipped generated files');
ok(prompt.includes('Check tests'), 'prompt includes checklist');
ok(prompt.includes(`[Diff truncated at ${MAX_DIFF_BYTES} bytes]`), 'prompt truncates oversized diffs');

// CLI invocation builder
const winGemini = buildCliInvocation('gemini', 'gemini-2.5-pro', 'win32');
ok(winGemini.cmd.toLowerCase().includes('cmd.exe'), 'win32 uses cmd.exe wrapper');
eq(winGemini.args.slice(0, 3), ['/d', '/c', 'gemini.cmd'], 'win32 invokes gemini.cmd');
ok(winGemini.args.includes('-m') && winGemini.args.includes('gemini-2.5-pro'), 'passes model to gemini');

const linuxClaude = buildCliInvocation('claude', 'sonnet', 'linux');
eq(linuxClaude.cmd, 'claude', 'posix invokes claude directly');
ok(linuxClaude.args.includes('--permission-mode') && linuxClaude.args.includes('plan'), 'claude uses plan mode');
ok(linuxClaude.args.includes('--model') && linuxClaude.args.includes('sonnet'), 'passes model to claude');
ok(linuxClaude.args.includes('--strict-mcp-config'), 'Claude reviews load no MCP servers');
eq(linuxClaude.args[linuxClaude.args.indexOf('--max-budget-usd') + 1], String(CLAUDE_REVIEW_USD.routine), 'Claude reviews have a spend cap');
const riskyClaude = buildCliInvocation('claude', 'sonnet', 'linux', { highRisk: true });
eq(riskyClaude.args[riskyClaude.args.indexOf('--max-budget-usd') + 1], String(CLAUDE_REVIEW_USD['high-risk']), 'a larger cap for --high-risk');

// The prompt names files the size limit cut off.
const long = `diff --git a/tools/a.js b/tools/a.js\n${'x'.repeat(MAX_DIFF_BYTES)}\ndiff --git a/docs/b.md b/docs/b.md\n+y\n`;
ok(/Cut from the diff[^\n]*: docs\/b\.md/.test(buildPrompt({ base: 'main', branch: 'b', codeFiles: ['tools/a.js'], docFiles: ['docs/b.md'], generatedFiles: [], checklist: '', diff: long })), 'cut files are named');

// CLI smoke tests
const helpRes = spawnSync(process.execPath, ['tools/review-diff.js', '--help'], {
  cwd: path.join(__dirname, '..'),
  encoding: 'utf8'
});
eq(helpRes.status, 0, '--help exits 0');
ok(helpRes.stdout.includes('--copilot'), '--help documents --copilot');

// The dry run reads git, which does not work inside a dispatched agy run's sandbox (Phase 78, 5): skipped there only.
if (spawnSync('git', ['rev-parse', '--git-dir'], { cwd: path.join(__dirname, '..') }).status === 0) {
  const dryRes = spawnSync(process.execPath, ['tools/review-diff.js', '--dry-run', '--base=HEAD', '--with=claude'], {
    cwd: path.join(__dirname, '..'),
    encoding: 'utf8'
  });
  eq(dryRes.status, 0, '--dry-run --base=HEAD --with=claude exits 0');
} else console.log('review tests: dry run skipped (git does not work here, e.g. in an agy sandbox)');

// Cost limits (2026-12-04: Pro reviews of up to 58 turns used the $10 monthly Gemini cap in two days).
eq(parseArgs(['--high-risk']).highRisk, true, '--high-risk parses');
eq(parseArgs([]).highRisk, false, 'routine by default');
eq(reviewModel('gemini', parseArgs([])), GEMINI_MODELS.routine, 'Gemini reviews on Flash by default');
ok(/flash/.test(GEMINI_MODELS.routine) && /pro/.test(GEMINI_MODELS['high-risk']), 'Flash routine, Pro high-risk');
eq(reviewModel('gemini', parseArgs(['--high-risk'])), GEMINI_MODELS['high-risk'], '--high-risk uses Pro');
eq(reviewModel('gemini', parseArgs(['--high-risk', '--model=x'])), 'x', '--model wins');
eq(reviewModel('claude', parseArgs([])), CLAUDE_REVIEW_MODEL, 'Claude reviews on Sonnet');
eq(reviewModel('claude', parseArgs(['--high-risk'])), 'sonnet', 'Claude reviews on Sonnet, high-risk too');
eq(reviewModel('codex', parseArgs([])), CODEX_MODELS.routine, 'Codex reviews on Sol');
eq(reviewModel('codex', parseArgs(['--high-risk'])), CODEX_MODELS['high-risk'], 'Codex reviews high-risk on Astra');
eq(reviewerEnv('claude'), {}, 'no settings for Claude');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'review-test-'));
const env = reviewerEnv('gemini', tmp);
eq(JSON.parse(fs.readFileSync(env.GEMINI_CLI_SYSTEM_SETTINGS_PATH, 'utf8')), { model: { maxSessionTurns: GEMINI_MAX_TURNS } }, 'Gemini gets a turn cap');
ok(GEMINI_MAX_TURNS > 0 && GEMINI_MAX_TURNS <= 30, 'turn cap is set');

// A reviewer that hangs (a capped Gemini waits for ever) is stopped with every process it started, and a normal one
// still returns its output and reads the prompt from stdin.
async function reviewerLimits() {
  const leafFile = path.join(tmp, 'leaf.txt');
  // hang.js starts a child that records its pid, then both wait for ever.
  fs.writeFileSync(path.join(tmp, 'hang.js'), `const fs = require('node:fs');
if (process.argv[2] === 'leaf') { fs.writeFileSync(${JSON.stringify(leafFile)}, String(process.pid)); setInterval(() => {}, 1000); }
else { require('node:child_process').spawn(process.execPath, [__filename, 'leaf'], { stdio: 'ignore' }); setInterval(() => {}, 1000); }
`);
  const started = Date.now();
  const res = await runReviewer(process.execPath, [path.join(tmp, 'hang.js')], { cwd: tmp, input: '', timeoutMs: 3000 });
  ok(res.timedOut, 'a hung reviewer is stopped');
  ok(Date.now() - started >= 2900, 'not before its time limit');
  const pid = Number(fs.readFileSync(leafFile, 'utf8'));
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (const end = Date.now() + 10000; alive() && Date.now() < end;) await new Promise(r => setTimeout(r, 200));
  ok(!alive(), 'the reviewer\'s child process is gone too');
  const echo = await runReviewer(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { cwd: tmp, input: 'diff text', timeoutMs: 10000 });
  eq([echo.timedOut, echo.status, echo.stdout], [false, 0, 'diff text'], 'a normal review returns its output');
  // Characters of several bytes survive being split across output chunks.
  const split = await runReviewer(process.execPath, ['-e', "const b = Buffer.from('a — ≤ b'); process.stdout.write(b.subarray(0, 3)); setTimeout(() => process.stdout.write(b.subarray(3)), 50);"], { cwd: tmp, input: '', timeoutMs: 10000 });
  eq(split.stdout, 'a — ≤ b', 'output is decoded as whole characters');
}

// The kill needs permission to end other processes (refused inside Codex's sandbox: see tests/dispatch.test.js).
function canKillTrees() {
  if (process.platform !== 'win32') return true;
  const probe = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  const r = spawnSync('taskkill', ['/T', '/F', '/PID', String(probe.pid)], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) probe.kill();
  return r.status === 0;
}

(canKillTrees() ? reviewerLimits().then(() => '') : Promise.resolve(' (time-limit check skipped: this environment may not end other processes)'))
  .then(note => console.log(`review tests: ${n} passed${note}`), error => { console.error(error); process.exitCode = 1; })
  .finally(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
