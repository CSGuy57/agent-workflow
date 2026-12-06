// Cross-model local diff reviewer (Codex, Claude or Gemini, never the author's own vendor) with credit-gated GitHub Copilot trigger.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

// Gemini reviews cost (2026-12-04): on 3.1 Pro, a reviewer that kept reading files ran up to 58 turns and 5.6M tokens
// in one review, and about 30 reviews used the whole $10 monthly cap in two days. So: Flash by default, Pro only with
// --high-risk; at most GEMINI_MAX_TURNS turns (model.maxSessionTurns, through a settings file the CLI reads as system
// settings); and every reviewer is stopped after REVIEW_TIMEOUT_MS (a capped Gemini otherwise waits for ever).
const GEMINI_MODELS = { routine: 'gemini-3.8-flash', 'high-risk': 'gemini-3.1-pro-preview' };
const GEMINI_MAX_TURNS = 20;
// Review order (Phase 78, 5; agent usage review 2026-12): Codex reviews Claude's code first (Sol routine, Astra at
// high effort for --high-risk); Claude reviews Codex's and Antigravity's on Sonnet with a spend cap; Gemini Flash is
// the fallback for either, and Gemini Pro runs only when asked (--with=gemini --high-risk) while its cap has room.
const CODEX_MODELS = { routine: 'gpt-6.2-sol', 'high-risk': 'gpt-6.2-astra' };
const CLAUDE_REVIEW_MODEL = 'sonnet';
const CLAUDE_REVIEW_USD = { routine: 3, 'high-risk': 5 };   // Dan, 2026-12-05: $1 ran out on a 79 KB diff; tune from the ledger
const REVIEW_TIMEOUT_MS = 10 * 60 * 1000;

const { config, setConfig, parseConfig, matchesAny } = require('./config');
const project = require('./project');
const MAX_DIFF_BYTES = 180000;
const DEFAULT_MONTHLY_CREDITS = 1500;
const EFFORT_CREDIT_BUFFER = { lite: 35, balanced: 180 };

const normalizePath = p => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');

function isGeneratedPath(filePath) {
  const p = normalizePath(filePath);
  if (!p) return false;
  if (p === 'agent-workflow.json') return false;   // the review rules are always reviewed
  if (matchesAny(config().generatedPaths, p)) return true;
  if (matchesAny(project.GENERATED, p)) return true;   // Python and Gradle build output and caches
  if (/(?:^|\/)(?:dist|build)\//.test(p)) return true;
  if (/(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|bun\.lockb?|npm-shrinkwrap\.json)$/.test(p)) return true;   // lockfiles of every package manager, even when generatedPaths replaces the default list
  return /\.(?:lock|min\.js|min\.css|map|svg)$/i.test(p);
}

function isDocPath(filePath) {
  const p = normalizePath(filePath);
  if (!p) return false;
  if (p === '.gitignore' || p === '.gitattributes' || p === 'LICENSE') return true;
  if (p.startsWith('docs/')) return true;
  return /\.md$/i.test(p);
}

function classifyFiles(files) {
  const codeFiles = [];
  const docFiles = [];
  const generatedFiles = [];
  for (const raw of files) {
    const file = normalizePath(raw);
    if (!file) continue;
    if (isGeneratedPath(file)) generatedFiles.push(file);
    else if (isDocPath(file)) docFiles.push(file);
    else codeFiles.push(file);
  }
  return { codeFiles, docFiles, generatedFiles };
}

function pickReviewer(branch, explicitWith) {
  if (explicitWith !== undefined && explicitWith !== null && explicitWith !== '') {
    if (!['gemini', 'claude', 'codex'].includes(explicitWith)) {
      throw new Error(`Invalid reviewer "${explicitWith}": expected "gemini", "claude" or "codex".`);
    }
    return explicitWith;
  }
  const b = String(branch || '');
  if (b.startsWith('claude/')) return 'codex';
  if (b.startsWith('codex/') || b.startsWith('antigravity/')) return 'claude';
  return null;
}

// A review that timed out or hit its reviewer's quota or spend cap falls back to the next reviewer not yet tried,
// never the branch author's own vendor, except that Claude's code gets a capped Sonnet review as the last resort
// (Dan, 2026-12-05): claude/* goes Codex, Gemini Flash, Claude; codex/* Claude, Gemini; antigravity/* Claude,
// Gemini, Codex. tried: the reviewers that already ran. null: no fallback.
const FALLBACKS = { codex: ['gemini', 'claude'], claude: ['gemini', 'codex'], gemini: ['codex', 'claude'] };
const SPENT = {
  gemini: /RESOURCE_EXHAUSTED|\b429\b|spend(ing)? cap|quota/i,
  codex: /out of credits|usage limit|rate limit|quota|\b429\b/i,
  claude: /usage_limit_reached|usage limit|max_budget|max budget|budget/i
};
function fallbackReviewer(reviewer, branch, result, tried = [reviewer]) {
  if (!SPENT[reviewer]) return null;
  const spent = result.timedOut || (result.status !== 0 && SPENT[reviewer].test(`${result.stderr || ''}\n${result.stdout || ''}`));
  if (!spent) return null;
  const author = (/^(claude|codex)\//.exec(String(branch || '')) || [])[1];
  const next = FALLBACKS[reviewer].filter(r => !tried.includes(r) && r !== author);
  if (author === 'claude' && !next.length && !tried.includes('claude')) return 'claude';
  return next[0] || null;
}

function extractChecklist(agentsText) {
  const text = String(agentsText || '');
  const match = text.match(/^## PR Review Checklist\s*\r?\n([\s\S]*?)(?=^##\s|(?![\s\S]))/m);
  return match ? match[1].trim() : '';
}

function isCopilotCreditItem(item) {
  if (!item || typeof item !== 'object') return false;
  const sku = String(item.sku || '').trim().toLowerCase();
  if (sku === 'copilot_ai_credit' || sku === 'copilot ai credits' || sku === 'copilot_ai_unit') {
    return true;
  }
  const product = String(item.product || '').trim().toLowerCase();
  const unit = String(item.unitType || '').trim();
  return product === 'copilot' && /^ai[-_ ]?(credit|unit)s?$/i.test(unit);
}

function summarizeCopilotCredits(report, monthlyAllowance = DEFAULT_MONTHLY_CREDITS) {
  const items = report && Array.isArray(report.usageItems) ? report.usageItems : [];
  let used = 0;
  let netOverage = 0;
  for (const item of items) {
    if (!isCopilotCreditItem(item)) continue;
    const qty = Number(item.quantity ?? item.grossQuantity ?? 0);
    const net = Number(item.netAmount ?? 0);
    if (Number.isFinite(qty)) used += qty;
    if (Number.isFinite(net)) netOverage += net;
  }
  const allowance = Number.isFinite(monthlyAllowance) ? monthlyAllowance : DEFAULT_MONTHLY_CREDITS;
  const remaining = Math.max(0, allowance - used);
  return {
    used,
    remaining,
    netOverage,
    allowance,
    canRequest(effort = 'lite') {
      const buffer = EFFORT_CREDIT_BUFFER[effort] || EFFORT_CREDIT_BUFFER.lite;
      return netOverage <= 0 && remaining >= buffer;
    }
  };
}

function parseArgs(argv) {
  const opts = {
    with: null,
    base: null,
    model: null,
    copilot: null,
    pr: null,
    creditsLimit: DEFAULT_MONTHLY_CREDITS,
    checkCredits: false,
    dryRun: false,
    includeDocs: false,
    post: false,
    highRisk: false,
    printPrompt: false,
    help: false
  };

  const nextVal = (args, i, flag) => {
    if (i + 1 >= args.length || args[i + 1].startsWith('-')) {
      throw new Error(`Missing value for ${flag}.`);
    }
    return args[i + 1];
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--dry-run') { opts.dryRun = true; continue; }
    if (arg === '--include-docs') { opts.includeDocs = true; continue; }
    if (arg === '--post') { opts.post = true; continue; }
    if (arg === '--check-credits') { opts.checkCredits = true; continue; }
    if (arg === '--high-risk') { opts.highRisk = true; continue; }
    if (arg === '--print-prompt') { opts.printPrompt = true; continue; }

    if (arg === '--copilot') { opts.copilot = 'lite'; continue; }
    if (arg.startsWith('--copilot=')) {
      const val = arg.slice('--copilot='.length);
      if (val !== 'lite' && val !== 'balanced') {
        throw new Error(`Invalid --copilot effort "${val}": expected "lite" or "balanced".`);
      }
      opts.copilot = val;
      continue;
    }

    if (arg === '--with' || arg.startsWith('--with=')) {
      const val = arg === '--with' ? nextVal(argv, i++, '--with') : arg.slice('--with='.length);
      opts.with = pickReviewer('', val);
      continue;
    }

    if (arg === '--base' || arg.startsWith('--base=')) {
      const val = arg === '--base' ? nextVal(argv, i++, '--base') : arg.slice('--base='.length);
      if (!val || !/^[A-Za-z0-9._:/~^-]+$/.test(val)) throw new Error(`Invalid --base ref "${val}".`);
      opts.base = val;
      continue;
    }

    if (arg === '--model' || arg.startsWith('--model=')) {
      const val = arg === '--model' ? nextVal(argv, i++, '--model') : arg.slice('--model='.length);
      if (!val || !/^[A-Za-z0-9._:/-]+$/.test(val)) throw new Error(`Invalid --model name "${val}".`);
      opts.model = val;
      continue;
    }

    if (arg === '--pr' || arg.startsWith('--pr=')) {
      const val = arg === '--pr' ? nextVal(argv, i++, '--pr') : arg.slice('--pr='.length);
      if (!/^\d+$/.test(val) || Number(val) <= 0) throw new Error(`Invalid --pr number "${val}".`);
      opts.pr = Number(val);
      continue;
    }

    if (arg === '--credits-limit' || arg.startsWith('--credits-limit=')) {
      const val = arg === '--credits-limit' ? nextVal(argv, i++, '--credits-limit') : arg.slice('--credits-limit='.length);
      const num = Number(val);
      if (!val || !Number.isFinite(num) || num < 0) throw new Error(`Invalid --credits-limit "${val}".`);
      opts.creditsLimit = num;
      continue;
    }

    throw new Error(`Unknown argument "${arg}". Run with --help for usage.`);
  }
  return opts;
}

function truncateUtf8(text, maxBytes) {
  const buf = Buffer.from(String(text || ''), 'utf8');
  if (buf.length <= maxBytes) return String(text || '');
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8') + `\n\n[Diff truncated at ${maxBytes} bytes]`;
}

// The reviewer's last line decides whether an agent may merge (tools/gate.js): blocking or clear. No verdict line
// counts as blocking.
const VERDICT_INSTRUCTION = 'End with exactly one last line: "Verdict: blocking" if any finding must be fixed before merging (any High; ' +
  'a Medium bug, security issue or missing test for changed logic), otherwise "Verdict: clear".';
function parseVerdict(output) {
  const lines = String(output || '').split(/\r?\n/).map(l => l.replace(/[*_`#>]/g, '').trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^verdict:\s*(blocking|clear)\b/i.exec(lines[i]);
    if (m) return m[1].toLowerCase();
  }
  return 'unknown';
}

// Records the verdict for the reviewed commit in the worktree's git folder, where `agent-workflow gate` reads it.
function recordReview(repoRoot, record) {
  const r = runGit(['rev-parse', '--git-path', 'agent-workflow-review.json'], repoRoot);
  if (r.status !== 0) return;
  fs.writeFileSync(path.resolve(repoRoot, r.stdout.trim()), JSON.stringify(record, null, 2) + '\n');
}

function buildPrompt({ base, branch, codeFiles, docFiles, generatedFiles, checklist, diff }) {
  const truncatedDiff = truncateUtf8(diff, MAX_DIFF_BYTES);
  const cut = truncatedDiff === String(diff || '') ? []
    : [...codeFiles, ...docFiles].filter(f => !truncatedDiff.includes(`diff --git a/${f} `));
  const parts = [
    `Review the branch diff (${base}...HEAD on branch "${branch}") for correctness and safety.`,
    '',
    'Focus ONLY on concrete bugs, regressions, security issues, missing test coverage, and rule/checklist violations.',
    'Skip style nits. Cite `file:line` and severity (High/Medium/Low) for each finding, or say "No issues found." if clean.',
    VERDICT_INSTRUCTION,
    '',
    `Reviewed code files (${codeFiles.length}): ${codeFiles.join(', ') || '(none)'}`,
    `Reviewed doc/config files (${docFiles.length}): ${docFiles.join(', ') || '(none)'}`
  ];
  if (generatedFiles.length) {
    parts.push(`Skipped generated files (${generatedFiles.length}): ${generatedFiles.join(', ')}`);
  }
  if (cut.length) parts.push(`Cut from the diff by its size limit (read them in the repository): ${cut.join(', ')}`);
  if (checklist) {
    parts.push('', '## PR Review Checklist', checklist);
  }
  parts.push('', '## Unified Diff', '```diff', truncatedDiff.trimEnd(), '```', '');
  return parts.join('\n');
}

// highRisk: Codex at high reasoning effort, and Claude's larger spend cap (CLAUDE_REVIEW_USD).
function buildCliInvocation(reviewer, model, platform = process.platform, { highRisk = false } = {}) {
  if (!['gemini', 'claude', 'codex'].includes(reviewer)) {
    throw new Error(`Unsupported reviewer "${reviewer}".`);
  }
  const tier = highRisk ? 'high-risk' : 'routine';
  const baseArgs = reviewer === 'codex'
    // The prompt comes on stdin ("-"); read-only sandbox, so a review changes nothing.
    ? ['exec', '--sandbox', 'read-only', ...(model ? ['-m', model] : []), ...(highRisk ? ['-c', 'model_reasoning_effort=high'] : []), '-']
    : reviewer === 'gemini'
    ? ['-p', 'Review', '--approval-mode', 'plan', '--skip-trust', '-o', 'text', ...(model ? ['-m', model] : [])]
    : ['-p', '--permission-mode', 'plan', '--no-session-persistence', '--tools', 'Read,Grep,Glob', '--output-format', 'text',
      // No MCP servers: the reviewer needs only Read, Grep and Glob, and each server's tools add to every turn's input.
      '--strict-mcp-config', '--max-budget-usd', String(CLAUDE_REVIEW_USD[tier]), ...(model ? ['--model', model] : [])];

  if (platform === 'win32') {
    return {
      cmd: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/c', `${reviewer}.cmd`, ...baseArgs]
    };
  }
  return { cmd: reviewer, args: baseArgs };
}

// The model to ask for: --model wins; Gemini gets Flash, or Pro for --high-risk; Codex Sol, or Astra for
// --high-risk; Claude always Sonnet (capped in buildCliInvocation).
function reviewModel(reviewer, opts) {
  if (opts.model) return opts.model;
  const tier = opts.highRisk ? 'high-risk' : 'routine';
  if (reviewer === 'gemini') return GEMINI_MODELS[tier];
  if (reviewer === 'codex') return CODEX_MODELS[tier];
  return reviewer === 'claude' ? CLAUDE_REVIEW_MODEL : null;
}

// Extra environment for the reviewer CLI: for Gemini, a settings file capping the turns.
// Known gap (laptop check, 2026-12-05): on Windows Gemini skips a system settings file unless an administrator or
// SYSTEM owns its folder, so this turn cap is not applied there; the time limit and the AI Studio spend cap still are.
function reviewerEnv(reviewer, dir = os.tmpdir()) {
  if (reviewer !== 'gemini') return {};
  const file = path.join(dir, 'agent-workflow-review-gemini-settings.json');
  fs.writeFileSync(file, JSON.stringify({ model: { maxSessionTurns: GEMINI_MAX_TURNS } }, null, 2));
  return { GEMINI_CLI_SYSTEM_SETTINGS_PATH: file };
}

// Runs the reviewer with the prompt on stdin; after timeoutMs kills its whole process tree (on Windows the CLI runs
// under cmd.exe, and spawnSync's timeout would kill only cmd.exe and then wait on the orphan's pipes).
function runReviewer(cmd, args, { cwd, input, env, timeoutMs = REVIEW_TIMEOUT_MS }) {
  return new Promise(resolve => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, shell: false, windowsHide: true, detached: process.platform !== 'win32' });
    let stdout = '', stderr = '', timedOut = false, grace = null;
    child.stdout.setEncoding('utf8');   // decode whole characters across chunks
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    const finish = result => { clearTimeout(timer); clearTimeout(grace); resolve(result); };
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true });
      else { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }
      // If the kill was refused, a surviving process keeps the pipes open and 'close' never comes: give up anyway.
      grace = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); finish({ stdout, stderr, status: null, timedOut }); }, 5000);
    }, timeoutMs);
    child.on('error', error => finish({ error, stdout, stderr, status: null, timedOut }));
    child.on('close', status => finish({ stdout, stderr, status, timedOut }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function runCmd(cmd, args, options = {}) {
  return spawnSync(cmd, args, {
    encoding: 'utf8',
    shell: false,
    maxBuffer: 20 * 1024 * 1024,
    ...options
  });
}

function runGit(args, cwd) {
  return runCmd('git', args, { cwd });
}

function runGh(args, cwd, input) {
  const opts = { cwd };
  if (input !== undefined) opts.input = input;
  return runCmd('gh', args, opts);
}

function fetchCopilotCredits(monthlyAllowance, cwd) {
  const userRes = runGh(['api', 'user', '--jq', '.login'], cwd);
  if (userRes.error) {
    return { ok: false, reason: 'error', message: `Failed to run gh: ${userRes.error.message}` };
  }
  if (userRes.status !== 0) {
    return { ok: false, reason: 'error', message: `Failed to identify GitHub user: ${(userRes.stderr || userRes.stdout || '').trim()}` };
  }
  const login = userRes.stdout.trim();
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + 1;
  const usageRes = runGh(['api', `users/${login}/settings/billing/usage?year=${year}&month=${month}`], cwd);
  if (usageRes.status !== 0) {
    const msg = `${usageRes.stderr || ''}\n${usageRes.stdout || ''}`;
    if (/403|404|"user" scope|needs the "user" scope|Plan/i.test(msg)) {
      return {
        ok: false,
        reason: 'missing_scope',
        message: 'Cannot check remaining Copilot credits (gh token needs "user" scope). Run once: gh auth refresh -h github.com -s user'
      };
    }
    return { ok: false, reason: 'error', message: `Failed to check Copilot billing usage: ${msg.trim()}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(usageRes.stdout);
  } catch (err) {
    return { ok: false, reason: 'error', message: `Invalid JSON from billing API: ${err.message}` };
  }
  return {
    ok: true,
    login,
    year,
    month,
    summary: summarizeCopilotCredits(parsed, monthlyAllowance)
  };
}

function requestCopilotReview(effort, prNumber, monthlyAllowance, dryRun, cwd) {
  if (dryRun) {
    const buffer = EFFORT_CREDIT_BUFFER[effort] || EFFORT_CREDIT_BUFFER.lite;
    console.log(`GitHub Copilot (${effort}): dry-run — would verify >= ${buffer} included credits remain before requesting.`);
    return { skipped: false, dryRun: true };
  }
  const credits = fetchCopilotCredits(monthlyAllowance, cwd);
  if (!credits.ok) {
    console.error(`Skipping GitHub Copilot (${effort}) review: ${credits.message}`);
    return { skipped: true, reason: credits.reason };
  }
  const { summary } = credits;
  const buffer = EFFORT_CREDIT_BUFFER[effort] || EFFORT_CREDIT_BUFFER.lite;
  if (!summary.canRequest(effort)) {
    console.log(
      `Skipping GitHub Copilot (${effort}) review: ${summary.used.toFixed(2)}/${summary.allowance} monthly credits used ` +
      `(~${summary.remaining.toFixed(2)} remaining, net overage $${summary.netOverage.toFixed(2)}; need >= ${buffer} buffer).`
    );
    return { skipped: true, reason: 'exhausted' };
  }

  const repoRes = runGh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], cwd);
  if (repoRes.status !== 0 || !repoRes.stdout.trim()) {
    console.error(`Skipping GitHub Copilot (${effort}) review: could not resolve repo (${(repoRes.stderr || '').trim()}).`);
    return { skipped: true, reason: 'repo_error' };
  }
  const repo = repoRes.stdout.trim();

  let pr = prNumber;
  if (!pr) {
    const prRes = runGh(['pr', 'view', '--json', 'number', '--jq', '.number'], cwd);
    if (prRes.status !== 0 || !/^\d+$/.test(prRes.stdout.trim())) {
      console.error(`Skipping GitHub Copilot (${effort}) review: no open PR found for current branch (pass --pr=<number>).`);
      return { skipped: true, reason: 'no_pr' };
    }
    pr = Number(prRes.stdout.trim());
  }

  const reqRes = runGh(
    ['api', '-X', 'POST', `repos/${repo}/pulls/${pr}/copilot-code-review`, '-f', `review_effort=${effort}`],
    cwd
  );
  if (reqRes.status !== 0) {
    console.error(`GitHub Copilot (${effort}) review request failed: ${(reqRes.stderr || reqRes.stdout || '').trim()}`);
    return { skipped: true, reason: 'request_failed' };
  }
  console.log(
    `Requested GitHub Copilot (${effort}) review on ${repo}#${pr} ` +
    `(${summary.remaining.toFixed(2)}/${summary.allowance} monthly credits remaining).`
  );
  return { skipped: false, pr, repo };
}

function usageText() {
  return [
    'Usage: agent-workflow review [options]',
    '',
    'Options:',
    '  --with=gemini|claude|codex  Override the reviewer (Codex for claude/*, Claude on Sonnet for codex/* and',
    '                          antigravity/*); a spent or hung reviewer falls back by itself (Gemini Flash first)',
    '  --base=<ref>            Base git ref (default: the baseBranch setting, main unless set; else origin/<it>)',
    '  --model=<name>          Pass an explicit model name to the reviewer',
    '  --high-risk             Codex on Astra at high effort, Claude with a $5 cap, Gemini on Pro (auth,',
    '                          locking, money, migrations, security)',
    '  --copilot[=lite|balanced]',
    '                          After a clean local review, trigger GitHub Copilot ONLY',
    '                          when included monthly credits remain (fail-closed)',
    '  --pr=<number>           Target PR number for --copilot or --post',
    '  --credits-limit=<num>   Monthly included Copilot credit allowance (default: 1500)',
    '  --check-credits         Print current month Copilot AI credit usage and exit',
    '  --include-docs          Review even when only docs/config files changed',
    '  --post                  Post local review output as a PR comment via gh',
    '  --dry-run               Show reviewer, file classification, and diff size only',
    '  --print-prompt          Print the review prompt and stop (for a reviewer run by hand, such as a subagent)',
    '  -h, --help              Show this help'
  ].join('\n');
}

async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(err.message);
    return 1;
  }
  if (opts.help) {
    console.log(usageText());
    return 0;
  }

  const rootRes = runGit(['rev-parse', '--show-toplevel'], process.cwd());
  if (rootRes.status !== 0) {
    console.error('Not inside a git repository.');
    return 1;
  }
  const repoRoot = rootRes.stdout.trim();

  if (opts.checkCredits) {
    const credits = fetchCopilotCredits(opts.creditsLimit, repoRoot);
    if (!credits.ok) {
      console.error(credits.message);
      return 1;
    }
    const s = credits.summary;
    console.log(
      `Copilot AI credits (${credits.login}, ${credits.year}-${String(credits.month).padStart(2, '0')}): ` +
      `${s.used.toFixed(2)} used / ${s.allowance} included (${s.remaining.toFixed(2)} remaining, net overage $${s.netOverage.toFixed(2)})`
    );
    return 0;
  }

  const branchRes = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot);
  const branch = branchRes.status === 0 ? branchRes.stdout.trim() : '';

  let base = opts.base;
  if (!base) {
    // The working copy's setting names the base; the review rules themselves still come from that base, below.
    const name = config().baseBranch;
    base = runGit(['rev-parse', '--verify', name], repoRoot).status === 0 ? name : `origin/${name}`;
  }

  // The review rules come from the base branch, not from the branch under review: a change cannot exclude itself.
  const baseConfig = runGit(['show', `${base}:agent-workflow.json`], repoRoot);
  // A base with no config means the defaults, never the branch's own file (that would let a branch write its own review rules).
  setConfig(baseConfig.status === 0 ? parseConfig(baseConfig.stdout, `${base}:agent-workflow.json`) : {});

  const dirtyRes = runGit(['status', '--porcelain'], repoRoot);
  if (dirtyRes.status === 0 && dirtyRes.stdout.trim()) {
    console.error('Note: working tree has uncommitted changes; reviewing committed diff ' + `${base}...HEAD.`);
  }

  const filesRes = runGit(['diff', '--name-only', '--no-renames', `${base}...HEAD`], repoRoot);
  if (filesRes.status !== 0) {
    console.error(`git diff failed against "${base}": ${(filesRes.stderr || '').trim()}`);
    return 1;
  }
  const changedFiles = filesRes.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (!changedFiles.length) {
    console.log(`No changes relative to ${base}.`);
    return 0;
  }

  const { codeFiles, docFiles, generatedFiles } = classifyFiles(changedFiles);
  if (codeFiles.length === 0 && !opts.includeDocs) {
    console.log(`Docs/generated-only diff (${changedFiles.length} file(s)) — skipping AI review (pass --include-docs to override).`);
    return 0;
  }

  let reviewer;
  try {
    reviewer = opts.printPrompt ? 'none' : pickReviewer(branch, opts.with);
  } catch (err) {
    console.error(err.message);
    return 1;
  }
  if (!reviewer) {
    console.error(`Could not infer cross-model reviewer from branch "${branch}". Pass --with=codex, --with=claude or --with=gemini.`);
    return 1;
  }

  const reviewFiles = [...codeFiles, ...docFiles];
  if (!reviewFiles.length) {
    console.log('Only generated files changed — skipping AI review.');
    return 0;
  }

  // Code first: a large document must not push the code past the prompt's size limit.
  let diff = '';
  for (const files of [codeFiles, docFiles]) {
    if (!files.length) continue;
    const diffRes = runGit(['diff', `${base}...HEAD`, '--', ...files], repoRoot);
    if (diffRes.status !== 0) {
      console.error(`Failed to compute diff: ${(diffRes.stderr || '').trim()}`);
      return 1;
    }
    diff += diffRes.stdout || '';
  }

  if (opts.dryRun && !opts.printPrompt) {
    const diffBytes = Buffer.byteLength(diff, 'utf8');
    const diffLines = diff ? diff.split(/\r?\n/).length : 0;
    console.log(`Base: ${base}`);
    console.log(`Branch: ${branch}`);
    const model = reviewModel(reviewer, opts);
    console.log(`Reviewer: ${reviewer}${model ? ` (${model})` : ''}`);
    console.log(`Included files (${reviewFiles.length}): ${reviewFiles.join(', ')}`);
    console.log(`Skipped generated (${generatedFiles.length}): ${generatedFiles.join(', ') || '(none)'}`);
    console.log(`Filtered diff: ${diffBytes} bytes, ${diffLines} lines`);
    if (opts.copilot) {
      requestCopilotReview(opts.copilot, opts.pr, opts.creditsLimit, true, repoRoot);
    }
    return 0;
  }

  const baseAgents = runGit(['show', `${base}:${config().agentsFile}`], repoRoot);   // the base's checklist, for the same reason
  const checklist = baseAgents.status === 0 ? extractChecklist(baseAgents.stdout) : '';
  const prompt = buildPrompt({ base, branch, codeFiles, docFiles, generatedFiles, checklist, diff });
  if (opts.printPrompt) {
    console.log(prompt);
    return 0;
  }
  const reviewedHead = runGit(['rev-parse', 'HEAD'], repoRoot).stdout.trim();
  const review = (who, model) => {
    const { cmd, args } = buildCliInvocation(who, model, process.platform, { highRisk: opts.highRisk });
    console.error(`Reviewing with ${who}${model ? ` (${model})` : ''}; stopped after ${REVIEW_TIMEOUT_MS / 60000} minutes.`);
    return runReviewer(cmd, args, { cwd: repoRoot, input: prompt, env: reviewerEnv(who) });
  };
  let reviewRes = await review(reviewer, reviewModel(reviewer, opts));
  const first = reviewer, tried = [reviewer];
  let fallback = null;
  for (let next; (next = fallbackReviewer(reviewer, branch, reviewRes, tried));) {
    const said = `${reviewRes.stdout || ''}\n${reviewRes.stderr || ''}`.trim().split(/\r?\n/).slice(-5).join('\n');
    console.error(`The ${reviewer} review ${reviewRes.timedOut ? 'timed out' : 'hit its quota or spend cap'}: falling back to ${next}.${said ? `\n${reviewer} said:\n${said}` : ''}`);
    fallback = reviewer = next;   // --model named the first reviewer's model; a fallback takes its own (Gemini: Flash)
    tried.push(next);
    reviewRes = await review(reviewer, reviewModel(reviewer, { highRisk: false }));
  }
  if (reviewRes.timedOut) {
    console.error(`The ${reviewer} review took over ${REVIEW_TIMEOUT_MS / 60000} minutes and was stopped. ` +
      'Rerun it, or pick another reviewer with --with=claude or --with=codex.');
    return 1;
  }
  if (reviewRes.error) {
    if (reviewRes.error.code === 'ENOENT') {
      console.error(`Reviewer CLI "${reviewer}" was not found on PATH.`);
    } else {
      console.error(`Failed to invoke "${reviewer}": ${reviewRes.error.message}`);
    }
    return 1;
  }
  if (reviewRes.status !== 0) {
    if (reviewRes.stdout) process.stdout.write(reviewRes.stdout);
    if (reviewRes.stderr) process.stderr.write(reviewRes.stderr);
    return reviewRes.status || 1;
  }

  const output = (reviewRes.stdout || '').trim();
  console.log(output);
  const verdict = parseVerdict(output);
  recordReview(repoRoot, { head: reviewedHead, base, reviewer, fallback: !!fallback, highRisk: opts.highRisk, verdict, at: new Date().toISOString() });
  if (verdict === 'unknown') console.error('The review ended with no "Verdict:" line, so it counts as blocking.');

  if (opts.post && output) {
    const commentArgs = ['pr', 'comment', ...(opts.pr ? [String(opts.pr)] : []), '--body-file', '-'];
    const body = `### Local AI Review (${reviewer})\n\n${output}\n`;
    const postRes = runGh(commentArgs, repoRoot, body);
    if (postRes.status !== 0) {
      console.error(`Failed to post PR comment: ${(postRes.stderr || postRes.stdout || '').trim()}`);
      return 1;
    }
    if (postRes.stdout.trim()) console.log(postRes.stdout.trim());
  }

  if (opts.copilot) {
    requestCopilotReview(opts.copilot, opts.pr, opts.creditsLimit, false, repoRoot);
  }
  if (fallback && opts.highRisk) {
    console.error(`The ${first} review a high-risk change needs did not run: the findings above are the ${reviewer} fallback's. Rerun it when ${first} has quota.`);
    return 1;
  }
  return 0;
}

if (require.main === module) {
  main().then(code => { process.exitCode = code; }, error => { console.error(error); process.exitCode = 1; });
}

module.exports = {
  MAX_DIFF_BYTES,
  DEFAULT_MONTHLY_CREDITS,
  EFFORT_CREDIT_BUFFER,
  isGeneratedPath,
  isDocPath,
  classifyFiles,
  pickReviewer,
  fallbackReviewer,
  extractChecklist,
  isCopilotCreditItem,
  summarizeCopilotCredits,
  parseArgs,
  truncateUtf8,
  buildPrompt,
  parseVerdict,
  VERDICT_INSTRUCTION,
  buildCliInvocation,
  GEMINI_MODELS,
  CODEX_MODELS,
  CLAUDE_REVIEW_MODEL,
  CLAUDE_REVIEW_USD,
  GEMINI_MAX_TURNS,
  REVIEW_TIMEOUT_MS,
  reviewModel,
  reviewerEnv,
  runReviewer,
  main
};
