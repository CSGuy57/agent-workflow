#!/usr/bin/env node
// agent-workflow <tool> [args]: runs one shared tool in the current project (its git root is where agent-workflow.json lives).
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const TOOLS = { dispatch: 'dispatch.js', review: 'review-diff.js', status: 'status.js', usage: 'usage.js', quality: 'quality.js', rules: 'rules.js', init: 'init.js', gate: 'gate.js', gradle: 'gradle.js', bump: 'bump.js' };
const [name, ...args] = process.argv.slice(2);
if (!name || !Object.hasOwn(TOOLS, name)) {
  const help = !name || name === '-h' || name === '--help';
  (help ? console.log : console.error)(`Usage: agent-workflow <${Object.keys(TOOLS).join('|')}> [args]`);
  process.exit(help ? 0 : 2);
}
const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'tools', TOOLS[name]), ...args], { stdio: 'inherit' });
process.exit(r.status === null ? 1 : r.status);
