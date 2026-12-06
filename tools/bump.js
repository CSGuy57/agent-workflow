// agent-workflow bump --ref COMMIT_SHA [--body FILE] [--no-lockfile]
// Moves a project's agent-workflow pin to another commit of this repo, in one step that a pull request can carry:
//   package.json   the agent-workflow dependency's #SHA (only that text changes; formatting is kept)
//   the lockfile   updated by the project's own package manager, lockfile only (no node_modules, no install scripts)
//   rules file     the shared rules block re-synced from the copy running bump (run bump from the NEW version)
// --body FILE writes a pull request description: the old and new commit, the commits in between (when this copy is a
// git checkout that has them), and whether the shared rules changed.
// The bump-adopters GitHub workflow in this repo runs it in each project listed in adopters.json; by hand:
//   npx github:CSGuy57/agent-workflow#NEW_SHA bump --ref NEW_SHA
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { spawnSync } = require('node:child_process');
const { root, loadConfig } = require('./config');
const { withBlock, blockState } = require('./rules');
const { packageManager, command } = require('./pm');

const REPO_URL = 'https://github.com/CSGuy57/agent-workflow';
const SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies'];
// A pinned spec: github:owner/agent-workflow#SHA, or a git URL ending in agent-workflow(.git)#SHA.
const PIN = /^(.*agent-workflow(?:\.git)?#)([0-9a-f]{40})$/i;

// package.json's text with the agent-workflow pin moved to `ref`: { text, from, section }. Throws when there is no
// pinned dependency, or it is not pinned to a full SHA (a branch or tag would move by itself).
function repin(pkgText, ref) {
  if (!/^[0-9a-f]{40}$/i.test(ref)) throw new Error('--ref must be a full 40-character commit SHA, so the pin cannot move.');
  const pkg = JSON.parse(String(pkgText).replace(/^﻿/, ''));
  const section = SECTIONS.find(s => pkg[s] && typeof pkg[s]['agent-workflow'] === 'string');
  if (!section) throw new Error('package.json has no agent-workflow dependency to bump; set the project up with agent-workflow init first.');
  const spec = pkg[section]['agent-workflow'];
  const m = PIN.exec(spec);
  if (!m) throw new Error(`package.json pins agent-workflow as "${spec}", not to a full commit SHA; bump only moves a SHA pin.`);
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const entry = new RegExp(`("agent-workflow"\\s*:\\s*")${esc(spec)}(")`, 'g');
  const hits = String(pkgText).match(entry) || [];
  if (hits.length !== 1) throw new Error(`package.json names the agent-workflow dependency ${hits.length} times; fix it by hand.`);
  const text = String(pkgText).replace(entry, (_, a, b) => `${a}${m[1]}${ref.toLowerCase()}${b}`);
  return { text, from: m[2].toLowerCase(), section };
}

// The words that update only the lockfile, or null when the project has none. Yarn 1 has no lockfile-only mode.
function lockCommand(dir) {
  const pm = packageManager(dir);
  const lock = require('./pm').LOCKFILES.find(([f, name]) => name === pm.name && fs.existsSync(path.join(dir, f)));
  if (!lock) return null;
  if (pm.name === 'npm') return ['npm', 'install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'];
  if (pm.name === 'pnpm') return ['pnpm', 'install', '--lockfile-only', '--ignore-scripts'];
  if (pm.name === 'bun') return ['bun', 'install', '--lockfile-only', '--ignore-scripts'];
  if (pm.install.includes('--immutable')) return ['yarn', 'install', '--mode=update-lockfile'];
  throw new Error('Yarn 1 cannot update yarn.lock without installing; run yarn install yourself after the bump.');
}

// The commits from `from` to `to` in this copy of agent-workflow, newest first, or null when this copy is not a git
// checkout holding both (an npm-installed copy has no history).
function commitsBetween(from, to) {
  const repo = path.join(__dirname, '..');
  const r = spawnSync('git', ['-C', repo, 'log', '--no-merges', '--format=%h %s', `${from}..${to}`], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  return r.stdout.split('\n').filter(Boolean);
}

// The pull request description for a bump.
function prBody({ from, to, rulesChanged, commits, rulesFile }) {
  const short = s => s.slice(0, 7);
  const lines = [
    `Moves this project's pinned agent-workflow from \`${short(from)}\` to \`${short(to)}\` ([changes](${REPO_URL}/compare/${from}...${to})).`,
    '',
    '**Goal:** keep this project on the current shared workflow tools and rules.',
    '',
    '**Done:** the pin in package.json, the lockfile' + (rulesChanged ? `, and the shared rules block in ${rulesFile}` : '') + '.',
    '',
    '**User-facing change:** none.',
    '',
    `**Shared rules:** ${rulesChanged ? `changed; the new block is in ${rulesFile} in this PR.` : 'unchanged.'}`,
    ''
  ];
  if (commits && commits.length) lines.push('**Commits in agent-workflow:**', '', ...commits.slice(0, 30).map(c => `- ${c}`),
    ...(commits.length > 30 ? [`- ... and ${commits.length - 30} more`] : []), '');
  lines.push('**Verification:** this project\'s own checks on this PR (they run the tests, including the rules drift check).',
    '',
    '**Next step:** review and merge, or close to stay on the old version. The next agent-workflow change replaces this PR\'s branch, so do not commit to it.',
    '',
    '_Opened automatically by agent-workflow\'s bump workflow. It never merges by itself._');
  return lines.join('\n') + '\n';
}

function main(argv) {
  const { values } = parseArgs({ args: argv, options: { ref: { type: 'string' }, body: { type: 'string' }, 'no-lockfile': { type: 'boolean' } } });
  const dir = root();
  const pkgFile = path.join(dir, 'package.json');
  try {
    if (!values.ref) throw new Error('Usage: agent-workflow bump --ref COMMIT_SHA [--body FILE] [--no-lockfile]');
    if (!fs.existsSync(pkgFile)) throw new Error('No package.json here: bump moves a package.json pin.');
    const cfg = loadConfig(dir);
    const { text, from } = repin(fs.readFileSync(pkgFile, 'utf8'), values.ref);
    const to = values.ref.toLowerCase();
    if (text !== fs.readFileSync(pkgFile, 'utf8')) fs.writeFileSync(pkgFile, text);
    console.log(from === to ? `agent-workflow is already pinned to ${to.slice(0, 7)}.` : `package.json: agent-workflow ${from.slice(0, 7)} -> ${to.slice(0, 7)}`);

    if (!values['no-lockfile'] && from !== to) {
      const words = lockCommand(dir);
      if (words) {
        const [cmd, args] = command(words);
        const r = spawnSync(cmd, args, { cwd: dir, stdio: ['ignore', 'inherit', 'inherit'] });
        if (r.status !== 0) throw new Error(`${words.join(' ')} failed (exit ${r.status}); the lockfile was not updated.`);
        console.log(`Lockfile updated (${words.join(' ')}).`);
      }
    }

    const rulesPath = path.join(dir, cfg.agentsFile);
    const before = fs.existsSync(rulesPath) ? fs.readFileSync(rulesPath, 'utf8') : '';
    const after = withBlock(before);
    const rulesChanged = blockState(before) !== 'current';
    if (rulesChanged) fs.writeFileSync(rulesPath, after);
    console.log(`${cfg.agentsFile}: shared rules block ${rulesChanged ? 'updated' : 'already current'}.`);

    if (values.body) fs.writeFileSync(values.body, prBody({ from, to, rulesChanged, commits: commitsBetween(from, to), rulesFile: cfg.agentsFile }));
    return 0;
  } catch (e) {
    console.error(e.message);
    return 1;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { repin, lockCommand, prBody, commitsBetween, main };
