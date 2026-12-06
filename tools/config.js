// Per-project settings for the shared tools, read from `agent-workflow.json` at the project root.
// Every key is optional; a missing file means the neutral defaults below. Unknown keys are an error (a typo
// would otherwise silently fall back to a default).
const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = {
  owner: 'the owner',                                  // who the agents hand questions to ("a question for Dan")
  planFile: 'docs/PLAN.md',                            // each phase's tier: a phase-list entry (68 or W1), a heading's Tier line or a table row (tools/plan.js)
  agentsFile: 'AGENTS.md',                             // shared rules; its "PR Review Checklist" feeds the reviewer
  handoffFile: 'HANDOFF.md',                           // live-state file agents must not edit
  baseBranch: 'main',                                  // the branch pull requests merge into (`master` in older repos)
  statusChecks: '',                                    // a module in the project (relative path) whose function returns extra `status` warnings
  sopDocs: [],                                         // docs a finished phase updates at the section it names
  referenceDocs: [],                                   // docs agents open only at the section a phase names
  generatedPaths: ['package-lock.json'],               // files a review skips: a path, a folder (`convex/_generated/`) or a glob (`*`, `**`)
  ownerReviewPaths: [],                                // paths whose change always stops for the owner (`agent-workflow gate`), on top of its built-in list
  forbiddenActions: [],                                // extra things a headless agent must never do ("run `clasp`")
  claudeTools: [],                                     // extra Bash(...) rules headless Claude may run unasked
  pythonExtras: []                                     // a Python project's extras dispatch installs in a new worktree (default: whichever of dev, test, tests it defines)
};

// A named script only, never a bare node / npm run: `<pm> run <script>` (npm, pnpm, yarn, bun), `node <file>.js`, or the
// pnpm / yarn shorthand `<pm> <script>` exactly (no `:*`, so no arguments), never one of their own commands.
// Python and Gradle projects may also name pytest or ruff through the project's python (`python -m pytest`, with `:*`
// for arguments), or one Gradle wrapper task with no arguments or options (`./gradlew test`; `--scan` would upload the
// build, `--init-script` load one). pytest's and ruff's arguments can reach outside the worktree (-p, --basetemp,
// --fix on another path), which grants nothing new: the agent can already edit the tests and conftest.py that
// `<pm> test` runs.
const SAFE_TOOL = /^Bash\((?:(?:npm|pnpm|yarn|bun) run [\w:-]+(?::\*)?|node [\w./-]+\.js|(pnpm|yarn) ([\w:-]+)|python -m (?:pytest|ruff check|ruff format)(?::\*)?|\.\/gradlew [A-Za-z:][\w:-]*)\)$/;
const PM_BUILTINS = new Set(('add audit bin cache config create dedupe deploy dlx doctor env exec fetch global i import info init install ' +
  'install-test it link licenses list ls node npm outdated pack patch patch-commit plugin prune publish rebuild remove rm root run ' +
  'self-update server set setup store unlink un uninstall up update upgrade version why workspace workspaces x').split(' '));
const safeTool = t => { const m = SAFE_TOOL.exec(t); return !!m && !(m[1] && PM_BUILTINS.has(m[2])); };

// A generatedPaths entry as a test on a changed path: `dir/` is that folder; `*` is any characters but `/`, `**` any
// path (`**/` also none); a plain path is that file, or the folder of that name.
function pathMatcher(pattern) {
  const p = normalize(pattern);
  if (p.endsWith('/')) return f => f.startsWith(p);
  if (!/[*?]/.test(p)) return f => f === p || f.startsWith(`${p}/`);
  const re = p.split(/(\*\*\/|\*\*|\*|\?)/).map(part => part === '**/' ? '(?:.*/)?' : part === '**' ? '.*' : part === '*' ? '[^/]*'
    : part === '?' ? '[^/]' : part.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('');
  return f => new RegExp(`^${re}$`).test(f);
}
const matchesAny = (patterns, file) => patterns.some(p => pathMatcher(p)(normalize(file)));
const normalize = p => String(p).replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
const PATH_KEYS = ['planFile', 'agentsFile', 'handoffFile'];
// A branch name passed to git and the GitHub API: letters, digits, `.`, `_`, `-` and inner `/`, no `..`, no leading `-`.
const BRANCH = /^(?!-)(?!.*\.\.)[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

// A relative path that stays inside the project: not empty, not absolute, no `..`.
function safeRelative(p) {
  const n = normalize(p);
  return n !== '' && !path.isAbsolute(n) && !/^[a-zA-Z]:/.test(n) && !n.split('/').includes('..');
}

// Settings from the text of an agent-workflow.json; `label` names it in errors. Used for the working copy and,
// by the reviewer, for the copy on the base branch (a branch under review must not set its own review rules).
function parseConfig(text, label) {
  let given;
  try { given = JSON.parse(String(text).replace(/^\uFEFF/, '')); }
  catch (e) { throw new Error(`${label} is not valid JSON: ${e.message}`); }
  if (!given || typeof given !== 'object' || Array.isArray(given)) throw new Error(`${label} must hold one JSON object.`);
  const unknown = Object.keys(given).filter(k => !Object.hasOwn(DEFAULTS, k));
  if (unknown.length) throw new Error(`${label}: unknown key(s) ${unknown.join(', ')}; allowed: ${Object.keys(DEFAULTS).join(', ')}.`);
  for (const [k, v] of Object.entries(given)) {
    if (typeof v !== typeof DEFAULTS[k] || Array.isArray(v) !== Array.isArray(DEFAULTS[k])) throw new Error(`${label}: "${k}" must be a ${Array.isArray(DEFAULTS[k]) ? 'list' : typeof DEFAULTS[k]}.`);
    if (Array.isArray(v) && v.some(x => typeof x !== 'string')) throw new Error(`${label}: "${k}" must be a list of strings.`);
  }
  if ('baseBranch' in given && !BRANCH.test(given.baseBranch)) throw new Error(`${label}: "baseBranch" must be a plain branch name such as main or master.`);
  for (const k of PATH_KEYS) if (k in given && !safeRelative(given[k])) throw new Error(`${label}: "${k}" must be a relative path inside the project.`);
  if (given.statusChecks && !safeRelative(given.statusChecks)) throw new Error(`${label}: "statusChecks" must be a relative path inside the project.`);
  for (const k of ['referenceDocs', 'sopDocs']) for (const p of given[k] || []) if (!safeRelative(p)) throw new Error(`${label}: "${k}" entry "${p}" must be a relative path inside the project.`);
  for (const t of given.claudeTools || []) if (!safeTool(t)) throw new Error(`${label}: claudeTools entry "${t}" must look like Bash(npm run <script>), Bash(pnpm run <script>), Bash(pnpm <script>), Bash(node <file>.js), Bash(python -m pytest:*) or Bash(./gradlew <task>): a bare node or npm run, or a package manager command such as pnpm exec, would let headless Claude run anything.`);
  for (const e of given.pythonExtras || []) if (!/^[A-Za-z0-9][\w.-]*$/.test(e)) throw new Error(`${label}: pythonExtras entry "${e}" must be an extra's name, such as dev.`);
  for (const g of given.ownerReviewPaths || []) if (!safeRelative(g.replace(/\/+$/, ''))) throw new Error(`${label}: ownerReviewPaths entry "${g}" must be a relative path inside the project.`);
  for (const g of given.generatedPaths || []) {
    if (!safeRelative(g.replace(/\/+$/, ''))) throw new Error(`${label}: generatedPaths entry "${g}" must be a relative path inside the project.`);
    if (/^(?:\*\*?\/?)+\*?$/.test(normalize(g))) throw new Error(`${label}: generatedPaths entry "${g}" would skip every file.`);
  }
  const out = { ...DEFAULTS, ...given };
  out.generatedPaths = out.generatedPaths.map(normalize);
  out.ownerReviewPaths = out.ownerReviewPaths.map(normalize);
  for (const k of PATH_KEYS) out[k] = normalize(out[k]);
  return out;
}

function loadConfig(root) {
  const file = path.join(root, 'agent-workflow.json');
  if (!fs.existsSync(file)) return { ...DEFAULTS };
  return parseConfig(fs.readFileSync(file, 'utf8'), file);
}

// The config of the repository the tool runs in (cwd's git root, or cwd). Loaded once; tests use setConfig.
let current;
// The project root: the git top level of the working directory (a worktree has its own), else the directory itself.
function root() {
  const r = require('node:child_process').spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : process.cwd();
}
function config() {
  if (!current) current = loadConfig(root());
  return current;
}
function setConfig(c) { current = c ? { ...DEFAULTS, ...c } : undefined; }

module.exports = { DEFAULTS, loadConfig, parseConfig, config, setConfig, root, pathMatcher, matchesAny };
