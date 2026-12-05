// Per-project settings for the shared tools, read from `agent-workflow.json` at the project root.
// Every key is optional; a missing file means the neutral defaults below. Unknown keys are an error (a typo
// would otherwise silently fall back to a default).
const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = {
  owner: 'the owner',                                  // who the agents hand questions to ("a question for Dan")
  planFile: 'docs/PLAN.md',                            // phase list with "**Phase N.** ... **Tier:** standard"
  agentsFile: 'AGENTS.md',                             // shared rules; its "PR Review Checklist" feeds the reviewer
  handoffFile: 'HANDOFF.md',                           // live-state file agents must not edit
  statusChecks: '',                                    // a module in the project (relative path) whose function returns extra `status` warnings
  sopDocs: [],                                         // docs a finished phase updates at the section it names
  referenceDocs: [],                                   // docs agents open only at the section a phase names
  generatedPaths: ['package-lock.json'],               // files a review skips
  forbiddenActions: [],                                // extra things a headless agent must never do ("run `clasp`")
  claudeTools: []                                      // extra Bash(...) rules headless Claude may run unasked
};

const SAFE_TOOL = /^Bash\((?:npm run [\w:-]+(?::\*)?|node [\w./-]+\.js)\)$/;   // a named script only, never a bare node / npm run
const normalize = p => String(p).replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
const PATH_KEYS = ['planFile', 'agentsFile', 'handoffFile'];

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
  for (const k of PATH_KEYS) if (k in given && !safeRelative(given[k])) throw new Error(`${label}: "${k}" must be a relative path inside the project.`);
  if (given.statusChecks && !safeRelative(given.statusChecks)) throw new Error(`${label}: "statusChecks" must be a relative path inside the project.`);
  for (const k of ['referenceDocs', 'sopDocs']) for (const p of given[k] || []) if (!safeRelative(p)) throw new Error(`${label}: "${k}" entry "${p}" must be a relative path inside the project.`);
  for (const t of given.claudeTools || []) if (!SAFE_TOOL.test(t)) throw new Error(`${label}: claudeTools entry "${t}" must look like Bash(npm run <script>) or Bash(node <file>.js): a bare node or npm run would let headless Claude run anything.`);
  const out = { ...DEFAULTS, ...given };
  out.generatedPaths = out.generatedPaths.map(normalize);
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

module.exports = { DEFAULTS, loadConfig, parseConfig, config, setConfig, root };
