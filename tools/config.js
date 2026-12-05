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
  sopDocs: [],                                         // docs a finished phase updates at the section it names
  referenceDocs: [],                                   // docs agents open only at the section a phase names
  generatedPaths: ['package-lock.json'],               // files a review skips
  forbiddenActions: [],                                // extra things a headless agent must never do ("run `clasp`")
  claudeTools: []                                      // extra Bash(...) rules headless Claude may run unasked
};

function loadConfig(root) {
  const file = path.join(root, 'agent-workflow.json');
  if (!fs.existsSync(file)) return { ...DEFAULTS };
  let given;
  try { given = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { throw new Error(`${file} is not valid JSON: ${e.message}`); }
  if (!given || typeof given !== 'object' || Array.isArray(given)) throw new Error(`${file} must hold one JSON object.`);
  const unknown = Object.keys(given).filter(k => !(k in DEFAULTS));
  if (unknown.length) throw new Error(`${file}: unknown key(s) ${unknown.join(', ')}; allowed: ${Object.keys(DEFAULTS).join(', ')}.`);
  for (const [k, v] of Object.entries(given)) {
    if (typeof v !== typeof DEFAULTS[k] || Array.isArray(v) !== Array.isArray(DEFAULTS[k])) throw new Error(`${file}: "${k}" must be a ${Array.isArray(DEFAULTS[k]) ? 'list' : typeof DEFAULTS[k]}.`);
    if (Array.isArray(v) && v.some(x => typeof x !== 'string')) throw new Error(`${file}: "${k}" must be a list of strings.`);
  }
  return { ...DEFAULTS, ...given };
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

module.exports = { DEFAULTS, loadConfig, config, setConfig, root };
