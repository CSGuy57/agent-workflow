// The shared rules block: one text (rules/shared-rules.md) synced between marker lines in each project's rules file
// (agentsFile in agent-workflow.json), so projects cannot drift.
//   agent-workflow rules sync    write or update the block (adds it at the end of the file the first time)
//   agent-workflow rules check   exit 1 when the block is missing or differs from the shared text
const fs = require('node:fs');
const path = require('node:path');
const { config, root } = require('./config');

const SHARED = path.join(__dirname, '..', 'rules', 'shared-rules.md');
const BEGIN = '<!-- agent-workflow:begin -->';
const END = '<!-- agent-workflow:end -->';
const BLOCK_RE = new RegExp(`${BEGIN}[\\s\\S]*?${END}`);

const sharedText = () => fs.readFileSync(SHARED, 'utf8').replace(/\r\n/g, '\n').trimEnd();
const block = () => `${BEGIN}\n${sharedText()}\n${END}`;

// The file's text with the shared block installed (replacing an old one, or appended).
// Only the block changes: the rest of the file keeps its text and its line endings (CRLF stays CRLF).
function withBlock(text) {
  const t = String(text);
  const eol = /\r\n/.test(t) ? '\r\n' : '\n';
  const mine = block().replace(/\n/g, eol);
  const re = new RegExp(`${BEGIN}[\\s\\S]*?${END}`);
  return re.test(t) ? t.replace(re, () => mine) : `${t.replace(/\s*$/, '')}${eol}${eol}${mine}${eol}`;
}
function blockState(text) {
  const m = String(text).replace(/\r\n/g, '\n').match(BLOCK_RE);
  if (!m) return 'missing';
  return m[0] === block() ? 'current' : 'drifted';
}

function main(argv) {
  const file = path.join(root(), config().agentsFile);
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (argv[0] === 'sync') {
    fs.writeFileSync(file, withBlock(text));
    console.log(`${config().agentsFile}: shared rules block ${blockState(text) === 'current' ? 'already current' : 'updated'}.`);
    return 0;
  }
  if (argv[0] === 'check') {
    const state = blockState(text);
    if (state === 'current') return 0;
    console.error(`${config().agentsFile}: the shared rules block is ${state}. Run: npx agent-workflow rules sync`);
    return 1;
  }
  console.error('Usage: agent-workflow rules <sync|check>');
  return 2;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { BEGIN, END, withBlock, blockState, block, main };
