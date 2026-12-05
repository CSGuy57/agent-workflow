// agent-workflow init [--owner NAME] [--ref COMMIT] [--dry-run]
// Sets a project up for the shared workflow in one step, and is safe to run again (it never overwrites what exists):
//   agent-workflow.json   created with the owner's name when absent
//   AGENTS.md             created when absent; the shared rules block is added or brought up to date
//   package.json          the agent-workflow dependency (pinned to --ref) and the npm run names, each only when absent
//   tests/workflow.test.js  a test that fails when the settings are invalid or the rules block drifts (when tests/ exists)
// Run it from the project: npx github:CSGuy57/agent-workflow#<commit> init --ref <commit>
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { root } = require('./config');
const { withBlock, blockState } = require('./rules');

const REPO = 'github:CSGuy57/agent-workflow';
const SCRIPTS = { review: 'agent-workflow review', status: 'agent-workflow status', dispatch: 'agent-workflow dispatch', usage: 'agent-workflow usage', quality: 'agent-workflow quality', rules: 'agent-workflow rules' };

const TEST = `// The shared agent-workflow package lives in its own repo and is pinned in package.json; this project owns only its
// settings. Fails when the settings are invalid or the shared rules block in the rules file has drifted.
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const { loadConfig } = require('agent-workflow/tools/config');
loadConfig(root);   // throws on an unknown key, a bad path or an unsafe tool entry
const cli = path.join(root, 'node_modules', 'agent-workflow', 'bin', 'agent-workflow.js');
const check = spawnSync(process.execPath, [cli, 'rules', 'check'], { cwd: root, encoding: 'utf8' });
assert.equal(check.status, 0, check.stderr + 'Run: npm run rules -- sync');
console.log('workflow tests: passed');
`;

// What init would do in \`dir\`, as a list of { file, action, content } (action: create | update). Pure apart from reading.
function plan(dir, { owner = 'the owner', ref = '' } = {}) {
  const out = [];
  const read = f => fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : null;

  if (read('agent-workflow.json') === null) out.push({ file: 'agent-workflow.json', action: 'create', content: JSON.stringify({ owner }, null, 2) + '\n' });

  const rules = read('AGENTS.md');
  if (rules === null) out.push({ file: 'AGENTS.md', action: 'create', content: withBlock('# Agent rules\n') });
  else if (blockState(rules) !== 'current') out.push({ file: 'AGENTS.md', action: 'update', content: withBlock(rules) });   // throws on broken markers

  const pkgText = read('package.json');
  if (pkgText !== null) {
    const pkg = JSON.parse(pkgText);
    const next = { ...pkg, scripts: { ...(pkg.scripts || {}) }, dependencies: { ...(pkg.dependencies || {}) } };
    let changed = false;
    if (!next.dependencies['agent-workflow'] && !(pkg.devDependencies || {})['agent-workflow']) {
      if (!ref) throw new Error('package.json has no agent-workflow dependency: pass --ref COMMIT (the commit of the agent-workflow repo to pin).');
      next.dependencies['agent-workflow'] = `${REPO}#${ref}`; changed = true;
    }
    for (const [name, cmd] of Object.entries(SCRIPTS)) if (!(name in next.scripts)) { next.scripts[name] = cmd; changed = true; }
    if (changed) out.push({ file: 'package.json', action: 'update', content: JSON.stringify(next, null, 2) + '\n' });
  }

  if (fs.existsSync(path.join(dir, 'tests')) && read('tests/workflow.test.js') === null) out.push({ file: 'tests/workflow.test.js', action: 'create', content: TEST });
  return out;
}

function main(argv) {
  const { values } = parseArgs({ args: argv, options: { owner: { type: 'string' }, ref: { type: 'string' }, 'dry-run': { type: 'boolean' } } });
  const dir = root();
  let steps;
  try { steps = plan(dir, { owner: values.owner, ref: values.ref }); } catch (e) { console.error(e.message); return 1; }
  if (!steps.length) { console.log('Already set up: nothing to change.'); return 0; }
  for (const s of steps) {
    console.log(`${values['dry-run'] ? 'Would ' + s.action : s.action === 'create' ? 'Created' : 'Updated'}: ${s.file}`);
    if (!values['dry-run']) { fs.mkdirSync(path.dirname(path.join(dir, s.file)), { recursive: true }); fs.writeFileSync(path.join(dir, s.file), s.content); }
  }
  if (!values['dry-run']) console.log('Next: npm install, then npm test. Edit agent-workflow.json for this project (docs in the agent-workflow repo, tools/config.js).');
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { plan, main };
