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
const count = (t, marker) => t.split(marker).length - 1;

// The markers must appear exactly once each, in order, or the file is not ours to rewrite: a sync that guessed
// could delete project text between a stray marker and the real one.
function markers(text) {
  const t = String(text), b = count(t, BEGIN), e = count(t, END);
  if (b === 0 && e === 0) return 'absent';
  if (b === 1 && e === 1 && t.indexOf(BEGIN) < t.indexOf(END)) return 'one';
  return 'malformed';
}

// The file's text with the shared block installed (replacing the old one, or appended). Only the block changes:
// the rest of the file keeps its text and its line endings (CRLF stays CRLF).
function withBlock(text) {
  const t = String(text);
  const state = markers(t);
  if (state === 'malformed') throw new Error(`the shared rules markers are duplicated, nested or unpaired; fix them by hand (exactly one ${BEGIN} then one ${END}), then sync.`);
  const eol = /\r\n/.test(t) ? '\r\n' : '\n';
  const mine = block().replace(/\n/g, eol);
  if (state === 'one') return t.replace(BLOCK_RE, () => mine);
  const lead = t === '' ? '' : t.endsWith(eol + eol) ? '' : t.endsWith(eol) ? eol : eol + eol;
  return `${t}${lead}${mine}${eol}`;
}
function blockState(text) {
  const state = markers(text);
  if (state === 'malformed') return 'malformed';
  const m = String(text).replace(/\r\n/g, '\n').match(BLOCK_RE);
  if (!m) return 'missing';
  return m[0] === block() ? 'current' : 'drifted';
}

// The rules file's path, refused when it (or a symlink on the way) leads outside the project.
function target() {
  const top = fs.realpathSync(root());
  const file = path.resolve(top, config().agentsFile);
  const real = fs.existsSync(file) ? fs.realpathSync(file) : path.join(fs.realpathSync(path.dirname(file)), path.basename(file));
  const rel = path.relative(top, real);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`${config().agentsFile} resolves outside the project (${real}); refusing to touch it.`);
  return file;
}

function main(argv) {
  let file;
  try { file = target(); } catch (e) { console.error(e.message); return 1; }
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (argv[0] === 'sync') {
    let next;
    try { next = withBlock(text); } catch (e) { console.error(`${config().agentsFile}: ${e.message}`); return 1; }
    fs.writeFileSync(file, next);
    console.log(`${config().agentsFile}: shared rules block ${blockState(text) === 'current' ? 'already current' : 'updated'}.`);
    return 0;
  }
  if (argv[0] === 'check') {
    const state = blockState(text);
    if (state === 'current') return 0;
    console.error(`${config().agentsFile}: the shared rules block is ${state}. Run: npx --no-install agent-workflow rules sync`);
    return 1;
  }
  console.error('Usage: agent-workflow rules <sync|check>');
  return 2;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { BEGIN, END, withBlock, blockState, block, main, sharedText };
