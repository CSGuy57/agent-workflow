// What kind of project a folder holds beyond its Node tooling, so dispatch can set up a new worktree the way the
// project builds, and init can give a non-Node project the dev-only package.json the shared tools run from:
//   python  pyproject.toml, setup.py or requirements.txt at the root: a virtual environment in .venv with the
//           project installed (editable) plus its development extras.
//   gradle  gradlew, build.gradle or build.gradle.kts at the root (WPILib robot code): the wrapper assembles the
//           project, which downloads its dependencies, without running the tests.
// Any project with git submodules (.gitmodules, such as a robot's shared lib at lib/) first checks them out: a new
// worktree starts with them empty, and the build stops without them.
// A folder can be both (rare); each setup runs. Node projects need nothing more than their package manager (tools/pm.js).
const fs = require('node:fs');
const path = require('node:path');

const PYTHON_MARKERS = ['pyproject.toml', 'setup.py', 'requirements.txt'];
const GRADLE_MARKERS = ['gradlew', 'build.gradle', 'build.gradle.kts'];
// Extras installed when the project's config names none: whichever of these pyproject.toml defines.
const DEFAULT_EXTRAS = ['dev', 'test', 'tests'];
const VENV = '.venv';
// Files a review always skips in these projects: build output and caches, never written by hand.
// Not the Gradle wrapper (gradle/wrapper/): it runs on every build, so a change to it is reviewed, and the gate
// stops it for the owner.
const GENERATED = ['**/.gradle/**', '**/.venv/**', '**/__pycache__/**', '**/*.egg-info/**', '**/*.pyc'];

const has = (dir, f) => fs.existsSync(path.join(dir, f));
function projectKinds(dir) {
  const kinds = [];
  if (PYTHON_MARKERS.some(f => has(dir, f))) kinds.push('python');
  if (GRADLE_MARKERS.some(f => has(dir, f))) kinds.push('gradle');
  return kinds;
}

// The names under pyproject.toml's [project.optional-dependencies] (a plain reading of its keys, not a TOML parser:
// a table header, then `name = [` lines until the next header).
function pythonExtras(text) {
  const lines = String(text || '').split(/\r?\n/);
  const start = lines.findIndex(l => /^\s*\[project\.optional-dependencies\]\s*$/.test(l));
  if (start < 0) return [];
  const out = [];
  for (const l of lines.slice(start + 1)) {
    if (/^\s*\[/.test(l)) break;
    const m = /^\s*"?([A-Za-z0-9][\w.-]*)"?\s*=/.exec(l);
    if (m) out.push(m[1]);
  }
  return out;
}

// The commands that set a fresh worktree up, in order: [{ words, what }]. windows: for tests.
// extras: the config's pythonExtras; empty means DEFAULT_EXTRAS that pyproject.toml defines.
function setupSteps(dir, { extras = [], windows = process.platform === 'win32' } = {}) {
  const steps = [];
  const kinds = projectKinds(dir);
  if (has(dir, '.gitmodules')) steps.push({ what: 'git submodules', words: ['git', 'submodule', 'update', '--init', '--recursive'] });
  if (kinds.includes('python')) {
    const py = path.join(VENV, windows ? 'Scripts' : 'bin', windows ? 'python.exe' : 'python');
    steps.push({ what: 'Python virtual environment', words: [windows ? 'python' : 'python3', '-m', 'venv', VENV] });
    if (has(dir, 'pyproject.toml') || has(dir, 'setup.py')) {
      const defined = has(dir, 'pyproject.toml') ? pythonExtras(fs.readFileSync(path.join(dir, 'pyproject.toml'), 'utf8')) : [];
      const chosen = extras.length ? extras : DEFAULT_EXTRAS.filter(e => defined.includes(e));
      steps.push({ what: 'the project and its development extras', words: [py, '-m', 'pip', 'install', '--quiet', '-e', chosen.length ? `.[${chosen.join(',')}]` : '.'] });
    }
    if (has(dir, 'requirements.txt')) steps.push({ what: 'requirements.txt', words: [py, '-m', 'pip', 'install', '--quiet', '-r', 'requirements.txt'] });
  }
  if (kinds.includes('gradle')) {
    const wrapper = has(dir, 'gradlew') ? (windows ? 'gradlew.bat' : './gradlew') : 'gradle';
    steps.push({ what: 'Gradle build without tests', words: [wrapper, '--no-daemon', 'assemble'] });
  }
  return steps;
}

// The environment with the worktree's .venv active (its scripts first on PATH, VIRTUAL_ENV set), when it has one,
// so `npm test`'s python and pytest are the worktree's own. Windows names the variable Path.
function withVenv(env, dir, windows = process.platform === 'win32') {
  const venv = path.join(dir, VENV);
  if (!fs.existsSync(venv)) return env;
  const out = { ...env, VIRTUAL_ENV: venv };
  const key = Object.keys(out).find(k => k.toUpperCase() === 'PATH') || 'PATH';
  out[key] = [path.join(venv, windows ? 'Scripts' : 'bin'), out[key]].filter(Boolean).join(windows ? ';' : ':');
  return out;
}

// The "test" script init writes into a new dev-only package.json: the project's own tests, then the drift check.
// Gradle: `build` (compile, any Spotless check and the unit tests), which is what WPILib robot CI runs.
function testScript(dir) {
  const kinds = projectKinds(dir);
  const parts = [];
  if (kinds.includes('python')) {
    const pyproject = has(dir, 'pyproject.toml') ? fs.readFileSync(path.join(dir, 'pyproject.toml'), 'utf8') : '';
    if (/\bruff\b/.test(pyproject)) parts.push('python -m ruff check .');
    parts.push('python -m pytest -q');
  }
  if (kinds.includes('gradle')) parts.push('agent-workflow gradle build');
  parts.push('agent-workflow rules check');
  return parts.join(' && ');
}

module.exports = { projectKinds, pythonExtras, setupSteps, withVenv, testScript, GENERATED, VENV, DEFAULT_EXTRAS };
