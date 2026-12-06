// agent-workflow gradle <task...>: runs the project's Gradle wrapper the same way on every system (./gradlew on
// Linux and macOS, gradlew.bat on Windows, whose npm scripts run under cmd.exe), so a dev-only package.json can name
// one test command for both. Runs from the project root; falls back to a gradle on PATH when there is no wrapper.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { root } = require('./config');
const { command } = require('./pm');

// The words that run tasks with the wrapper (or gradle) in dir.
function gradleWords(dir, tasks, windows = process.platform === 'win32') {
  const wrapper = fs.existsSync(path.join(dir, 'gradlew')) ? (windows ? 'gradlew.bat' : './gradlew') : 'gradle';
  return [wrapper, ...tasks];
}

function main(argv) {
  if (!argv.length || argv[0] === '-h' || argv[0] === '--help') { console.log('Usage: agent-workflow gradle <task...> (for example: agent-workflow gradle test)'); return argv.length ? 0 : 2; }
  const dir = root();
  const r = spawnSync(...command(gradleWords(dir, argv)), { cwd: dir, stdio: 'inherit' });
  if (r.error) { console.error(`Could not run Gradle: ${r.error.message}`); return 1; }
  return r.status === null ? 1 : r.status;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { gradleWords, main };
