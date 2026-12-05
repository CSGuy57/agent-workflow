// Run the standalone suites independently so one failure cannot hide the rest.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// A suite that hangs (an open server, timer or child) is killed, named and shown with what it printed.
const LIMIT_MS = 5 * 60000;

function run(file) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(__dirname, file)], {
      cwd: path.join(__dirname, '..'),
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: LIMIT_MS,
      killSignal: 'SIGKILL'
    });
    let output = '';
    let startError;
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data', chunk => { output += chunk; });
    }
    child.on('error', error => { startError = error.message; });
    child.on('close', (code, signal) => {
      const failure = startError || (signal ? `killed by ${signal}; the limit is ${LIMIT_MS / 60000} minutes` : code !== 0 ? `exit ${code}` : '');
      const heading = failure ? `FAIL ${file} (${failure})` : `PASS ${file}`;
      console.log(`${heading}\n${output.trimEnd()}`);
      resolve(failure ? file : null);
    });
  });
}

async function main() {
  const start = Date.now();
  const suites = [...fs.readdirSync(__dirname).filter(file => file.endsWith('.test.js')).sort()];
  const failures = (await Promise.all(suites.map(run))).filter(Boolean);
  const seconds = ((Date.now() - start) / 1000).toFixed(1);
  console.log(`\n${suites.length - failures.length}/${suites.length} suites passed in ${seconds}s.`);
  if (failures.length) {
    console.error('Failed suites: ' + failures.join(', '));
    process.exitCode = 1;
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
