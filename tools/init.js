// agent-workflow init [--owner NAME] [--ref COMMIT_SHA] [--dry-run]
// Sets a project up for the shared workflow in one step, and is safe to run again (it never overwrites what exists):
//   agent-workflow.json   created with the owner's name when absent
//   the rules file        (agentsFile, AGENTS.md by default) created when absent; the shared rules block added or updated
//   package.json          the agent-workflow devDependency (pinned to --ref, a full commit SHA) and the script names, each only
//                         when absent; a "test" script only when the project has none (otherwise it says what to add).
//                         A project with no package.json (Python, Gradle, other) gets a dev-only one: the pin, the
//                         scripts, and a test script that runs its own tests then the drift check (tools/project.js)
// What it tells you to run next uses the project's package manager (tools/pm.js: npm, pnpm, yarn or bun).
// Writes only regular files inside the project: a symlink or junction at a destination, or in the folders leading to it,
// stops init before anything is written. Run it from the project:
//   npx github:CSGuy57/agent-workflow#SHA init --ref SHA
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { root, loadConfig } = require('./config');
const { withBlock, blockState, sharedText } = require('./rules');
const { packageManager, runScript } = require('./pm');
const { projectKinds, testScript } = require('./project');

const REPO = 'github:CSGuy57/agent-workflow';
const SCRIPTS = { review: 'agent-workflow review', status: 'agent-workflow status', dispatch: 'agent-workflow dispatch', usage: 'agent-workflow usage', quality: 'agent-workflow quality', rules: 'agent-workflow rules', gate: 'agent-workflow gate' };
const CHECK = 'agent-workflow rules check';

// The destination's full path, refused when it, or any folder on the way, is a symlink or junction (a link could
// send a write outside the project); a missing part is fine, it will be created as a plain file or folder.
function safeDest(dir, rel) {
  let cur = fs.realpathSync(dir);
  for (const part of rel.split('/')) {
    cur = path.join(cur, part);
    let st;
    try { st = fs.lstatSync(cur); } catch { continue; }
    if (st.isSymbolicLink()) throw new Error(`${rel}: "${path.relative(dir, cur) || part}" is a link; init writes only plain files inside the project. Replace the link or edit the file by hand.`);
  }
  return cur;
}

// The project's already-installed copy must carry the same shared rules as the copy running init, or a fresh setup
// would fail its first drift check.
function checkInstalledMatches(dir) {
  const installed = path.join(dir, 'node_modules', 'agent-workflow', 'rules', 'shared-rules.md');
  if (fs.existsSync(installed) && fs.readFileSync(installed, 'utf8').replace(/\r\n/g, '\n').trimEnd() !== sharedText()) {
    throw new Error('the agent-workflow installed in this project has different shared rules from the copy running init. Run init from the pinned version (npx github:CSGuy57/agent-workflow#SHA init --ref SHA, with the SHA in package.json) or update the pin first.');
  }
}

// What init would do in `dir`: { steps: [{ file, action, content }], notes: [string], pm }. Reads only.
// pm: the project's package manager name, for the commands init names.
function plan(dir, { owner = 'the owner', ref = '' } = {}) {
  const steps = [], notes = [];
  const pm = packageManager(dir).name;
  const read = f => { const p = safeDest(dir, f); return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '') : null; };
  if (ref && !/^[0-9a-f]{40}$/i.test(ref)) throw new Error('--ref must be a full 40-character commit SHA, so the pin cannot move.');
  checkInstalledMatches(dir);

  const cfgFile = read('agent-workflow.json');
  if (cfgFile === null) steps.push({ file: 'agent-workflow.json', action: 'create', content: JSON.stringify({ owner }, null, 2) + '\n' });
  const rulesFile = loadConfig(dir).agentsFile;   // an existing config decides where the rules live (and throws if invalid)

  const rules = read(rulesFile);
  if (rules === null) steps.push({ file: rulesFile, action: 'create', content: withBlock('# Agent rules\n') });
  else if (blockState(rules) !== 'current') steps.push({ file: rulesFile, action: 'update', content: withBlock(rules) });   // throws on broken markers

  const pkgText = read('package.json');
  if (pkgText !== null) {
    const pkg = JSON.parse(pkgText);
    const next = { ...pkg, scripts: { ...(pkg.scripts || {}) } };
    let changed = false;
    // A development tool: pinned in devDependencies, so it never ships with the project's own package.
    if (!(pkg.dependencies || {})['agent-workflow'] && !(pkg.devDependencies || {})['agent-workflow']) {
      if (!ref) throw new Error('package.json has no agent-workflow dependency: pass --ref SHA (the full commit SHA of the agent-workflow repo to pin).');
      next.devDependencies = { ...(pkg.devDependencies || {}), 'agent-workflow': `${REPO}#${ref}` }; changed = true;
    }
    for (const [name, cmd] of Object.entries(SCRIPTS)) if (!(name in next.scripts)) { next.scripts[name] = cmd; changed = true; }
    if (!next.scripts.test) { next.scripts.test = CHECK; changed = true; }
    else if (!/\brules (?:-- )?check\b/.test(next.scripts.test)) notes.push(`Add the drift check to this project's test command, or it never runs: append \`&& ${runScript(pm, 'rules', ['check']).join(' ')}\` to the "test" script in package.json (currently: ${next.scripts.test}).`);
    if (changed) steps.push({ file: 'package.json', action: 'update', content: JSON.stringify(next, null, 2) + '\n' });
  } else {
    // A project that is not a Node package (Python, Gradle robot code, anything else) gets a dev-only package.json:
    // it pins the tools and holds the one test command (the project's own tests, then the drift check).
    if (!ref) {
      notes.push('No package.json: the tools run through npx (npx github:CSGuy57/agent-workflow#SHA status). Run init again with --ref SHA (the full commit SHA of the agent-workflow repo) to create a dev-only package.json that pins the tools and runs the tests with the drift check.');
      return { steps, notes, pm };
    }
    const kinds = projectKinds(dir);
    const pkg = {
      name: `${path.basename(dir).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[._-]+/, '') || 'project'}-dev`,
      private: true,
      description: `Developer tooling only (the shared agent workflow)${kinds.length ? `; the project itself is built by ${kinds.map(k => k === 'python' ? 'pyproject.toml / pip' : 'Gradle').join(' and ')}` : ''}.`,
      scripts: { test: testScript(dir), ...SCRIPTS },
      devDependencies: { 'agent-workflow': `${REPO}#${ref}` }
    };
    steps.push({ file: 'package.json', action: 'create', content: JSON.stringify(pkg, null, 2) + '\n' });
    if (kinds.includes('python')) notes.push('The test script runs the active environment\'s python: activate the project\'s virtual environment (with its dev extras installed) before npm test. Dispatch makes one per worktree (.venv).');
    notes.push('Commit the package-lock.json that npm install writes, so dispatch\'s clean install (npm ci) works.');
  }
  return { steps, notes, pm };
}

function main(argv) {
  const { values } = parseArgs({ args: argv, options: { owner: { type: 'string' }, ref: { type: 'string' }, 'dry-run': { type: 'boolean' } } });
  const dir = root();
  let result;
  try { result = plan(dir, { owner: values.owner, ref: values.ref }); } catch (e) { console.error(e.message); return 1; }
  const { steps, notes, pm } = result;
  if (!steps.length) console.log('Already set up: nothing to change.');
  for (const s of steps) {
    console.log(`${values['dry-run'] ? 'Would ' + s.action : s.action === 'create' ? 'Created' : 'Updated'}: ${s.file}`);
    if (values['dry-run']) continue;
    const dest = path.join(dir, s.file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, s.content, { flag: s.action === 'create' ? 'wx' : 'w' });   // wx: never write through something that appeared meanwhile
  }
  for (const n of notes) console.log(`NOTE: ${n}`);
  if (steps.length && !values['dry-run']) console.log(`Next: ${pm} install, then ${pm} test. If the rules check reports drift, run \`${runScript(pm, 'rules', ['sync']).join(' ')}\`. Edit agent-workflow.json for this project (tools/config.js lists every key).`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { plan, main, safeDest };
