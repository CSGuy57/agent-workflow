// The Claude plugin and the CLI that its commands call must stay in step.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

const plugin = JSON.parse(read('.claude-plugin/plugin.json'));
const market = JSON.parse(read('.claude-plugin/marketplace.json'));
const pkg = JSON.parse(read('package.json'));
assert.equal(plugin.name, 'agent-workflow');
assert.equal(market.plugins[0].name, plugin.name);
assert.equal(plugin.version, pkg.version, 'plugin and package share one version');
assert.equal(pkg.bin['agent-workflow'], 'bin/agent-workflow.js');

// Every `npx agent-workflow <tool>` a command or skill names exists in the CLI.
assert.ok(!/npx agent-workflow/.test(['commands/dispatch.md', 'commands/tune.md', 'commands/handoff.md', 'commands/pickup.md', 'skills/agent-ops/SKILL.md', 'rules/shared-rules.md'].map(read).join()), 'always npx --no-install: a plain npx can fetch a stranger\'s package of that name');
const cli = read('bin/agent-workflow.js');
for (const f of ['commands/dispatch.md', 'commands/tune.md', 'commands/handoff.md', 'commands/pickup.md', 'skills/agent-ops/SKILL.md']) {
  const text = read(f);
  for (const [, tool] of text.matchAll(/npx --no-install agent-workflow (\w+)/g)) assert.match(cli, new RegExp(`\\b${tool}:`), `${f}: ${tool} is a CLI tool`);
  for (const word of [/\bDan\b/, /clasp/i, /workbook/i, /docs\//, /AGENTS\.md/]) assert.doesNotMatch(text, word, `${f} has no ${word}`);
}
for (const f of Object.values(Object.fromEntries([...cli.matchAll(/(\w+): '([\w-]+\.js)'/g)].map(m => [m[1], 'tools/' + m[2]])))) assert.ok(fs.existsSync(path.join(root, f)), f);
console.log('plugin tests: passed');
