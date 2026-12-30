const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { gunzipSync } = require('node:zlib');
const { readProfile, ProcessLimitError } = require('../out/capture.js');
const { capturePool, bounds, refusal } = require('../scripts/capture-whole-pool.cjs');

const SOURCES = { 'LeanPool/Example/Good.lean': 'theorem good : True := trivial\n',
  'LeanPool/Example/Slow.lean': 'theorem slow : True := trivial\n', 'LeanPool/Other.lean': 'theorem other : True := trivial\n' };
// Stands in for `lake build +Module:olean ...`: writes the setup file of each module.
const LAKE = `#!/bin/sh
shift
for target in "$@"; do
  module=\${target#+}; module=\${module%:olean}
  file=.lake/build/ir/$(echo "$module" | tr . /).setup.json
  mkdir -p "$(dirname "$file")" && printf '{"name":"%s"}' "$module" > "$file"
done
`;
const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));

// A committed pool of three files, a stand-in for Lake, and a capture that fails as told.
async function fixture(t, failures) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whole-pool-failures-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const repository = path.join(directory, 'repository'), lake = path.join(directory, 'lake');
  await fs.mkdir(path.join(repository, 'LeanPool/Example'), { recursive: true });
  await fs.mkdir(path.join(repository, 'LeanPool/projects'));
  for (const [file, source] of Object.entries(SOURCES)) await fs.writeFile(path.join(repository, file), source);
  for (const [file, text] of [['lean-toolchain', 'leanprover/lean4:v4.36.0\n'], ['lakefile.toml', 'name = "fixture"\n'],
    ['LICENSE', 'Fixture license\n'], ['NOTICE', 'Fixture notice\n'], ['LeanPool/projects/example.yaml', 'name: Example\n']]) await fs.writeFile(path.join(repository, file), text);
  await fs.writeFile(lake, LAKE, { mode: 0o755 });
  execFileSync('git', ['init', '-q'], { cwd: repository });
  execFileSync('git', ['add', '.'], { cwd: repository });
  execFileSync('git', ['-c', 'user.name=Profile Test', '-c', 'user.email=profile@example.invalid', 'commit', '-qm', 'fixture'], { cwd: repository });
  const calls = [];
  const capture = async ({ file, output, limits }) => {
    const name = path.basename(file);
    calls.push(name);
    assert.deepEqual(limits, { seconds: 1800, memoryBytes: 16 * 2 ** 30 }, 'every capture is bounded');
    const failure = failures[name]?.(calls.filter(call => call === name).length);
    if (failure) throw failure;
    await fs.mkdir(path.dirname(output), { recursive: true });
    await fs.writeFile(output, JSON.stringify({ schemaVersion: 1, sourceFile: file, sourceText: await fs.readFile(file, 'utf8'),
      leanVersion: '4.36.0', elapsedMs: 12, nodes: [], declarations: [], moduleSetup: { mode: 'lake', options: {} } }));
    return readProfile(output);
  };
  const output = path.join(directory, 'recording'), signal = new AbortController().signal;
  return { directory, repository, output, calls, pass: () => capturePool(repository, output, lake, signal, capture) };
}
const overLimit = () => new ProcessLimitError('Stopped after 1800 seconds: over the time limit.', 'time');

test('a file that fails capture twice is left out and named, and the rest is published', async t => {
  const pool = await fixture(t, { 'Slow.lean': overLimit });
  await assert.rejects(pool.pass(), /1 files failed capture for the first time.*publication refused/);
  assert.equal((await readJson(path.join(pool.output, 'progress.json'))).stage, 'failed');
  await assert.rejects(fs.access(path.join(pool.output, 'final-coverage.json')), /ENOENT/);
  await pool.pass();
  assert.deepEqual(pool.calls.sort(), ['Good.lean', 'Other.lean', 'Slow.lean', 'Slow.lean'], 'only the failed file is captured again');
  const left = { path: 'LeanPool/Example/Slow.lean', error: 'Capture stopped at the time limit.' };
  const coverage = await readJson(path.join(pool.output, 'final-coverage.json'));
  assert.deepEqual([coverage.result, coverage.expected, coverage.successful, coverage.failed], ['PASS', 3, 2, 1]);
  assert.deepEqual(coverage.failedFiles, [left]);
  assert.deepEqual(coverage.limits, { fileSeconds: 1800, fileMemoryBytes: 16 * 2 ** 30, maxFailedFiles: 10, maxUncountedFiles: 100 });
  const overview = await readJson(path.join(pool.output, 'full/overview.json'));
  assert.deepEqual(overview.session.files.map(file => file.status), ['ok', 'error', 'ok']);
  assert.deepEqual(Object.keys(overview.files), ['LeanPool/Example/Good.lean', 'LeanPool/Other.lean']);
  assert.equal((await readJson(path.join(pool.output, 'errors.json')))[0].reason, 'time');

  const destination = path.join(pool.directory, 'public');
  execFileSync('python3', ['scripts/export-whole-pool.py', pool.output, destination], { cwd: path.join(__dirname, '..'), stdio: 'pipe' });
  const manifest = await readJson(path.join(destination, 'manifest.json'));
  assert.deepEqual([manifest.fileCount, manifest.failedFileCount], [2, 1]);
  const published = gunzipSync(await fs.readFile(path.join(destination, 'data/overview.json.gz'))).toString();
  assert.deepEqual(JSON.parse(published).session.files[1], { id: '1', ...left, status: 'error' });
  // What the viewer's header and coverage panel read.
  assert.equal(JSON.parse(published).session.plannedFileCount, 3);
  for (const text of [published, await fs.readFile(path.join(destination, 'coverage.json'), 'utf8'), JSON.stringify(manifest)]) {
    assert.equal(text.includes(pool.directory), false, 'no local path is published');
  }
});

test('a file that fails once and is then captured is published like any other', async t => {
  const pool = await fixture(t, { 'Slow.lean': attempt => attempt === 1 ? new Error('Lean profile capture failed (exit null).') : undefined });
  await assert.rejects(pool.pass(), /failed capture for the first time/);
  await pool.pass();
  const coverage = await readJson(path.join(pool.output, 'final-coverage.json'));
  assert.deepEqual([coverage.successful, coverage.failed, coverage.failedFiles], [3, 0, []]);
  assert.deepEqual(await readJson(path.join(pool.output, 'errors.json')), []);
});

test('more failed files than a publication may leave out refuse it', async t => {
  process.env.LEAN_POOL_PROFILE_MAX_FAILED_FILES = '1';
  t.after(() => { delete process.env.LEAN_POOL_PROFILE_MAX_FAILED_FILES; });
  const pool = await fixture(t, { 'Slow.lean': overLimit, 'Other.lean': () => new Error('Lean profile capture failed (exit 1).') });
  await assert.rejects(pool.pass(), /2 files failed capture for the first time/);
  await assert.rejects(pool.pass(), /2 files failed capture twice; a publication leaves out at most 1\..*publication refused/);
  await assert.rejects(fs.access(path.join(pool.output, 'final-coverage.json')), /ENOENT/);
  assert.equal((await readJson(path.join(pool.output, 'progress.json'))).failed, 2);
});

test('a failed project build refuses publication whatever else happened', () => {
  const capture = { stage: 'capture', path: 'LeanPool/A.lean' }, build = { stage: 'build', project: 'A' };
  assert.match(refusal([build], new Set(), 10), /1 project builds failed/);
  assert.match(refusal([capture, build], new Set([capture.path]), 10), /1 project builds failed/);
  assert.match(refusal([capture], new Set(), 10), /first time/);
  assert.match(refusal([capture], new Set([capture.path]), 0), /at most 0/);
  assert.equal(refusal([capture], new Set([capture.path]), 1), undefined);
  assert.equal(refusal([], new Set(['LeanPool/Old.lean']), 0), undefined);
});

test('the bounds have defaults, follow the environment and reject nonsense', t => {
  const names = ['LEAN_POOL_PROFILE_FILE_SECONDS', 'LEAN_POOL_PROFILE_FILE_MEMORY_GIB', 'LEAN_POOL_PROFILE_MAX_FAILED_FILES'];
  t.after(() => { for (const name of names) delete process.env[name]; });
  assert.deepEqual(bounds(), { fileSeconds: 1800, fileMemoryBytes: 16 * 2 ** 30, maxFailedFiles: 10, maxUncountedFiles: 100 });
  Object.assign(process.env, { [names[0]]: '60', [names[1]]: '0.5', [names[2]]: '0' });
  assert.deepEqual(bounds(), { fileSeconds: 60, fileMemoryBytes: 2 ** 29, maxFailedFiles: 0, maxUncountedFiles: 100 });
  for (const [name, value] of [[names[0], '0'], [names[0], 'soon'], [names[1], '-1'], [names[2], '1.5'], [names[2], '-1']]) {
    const previous = process.env[name];
    process.env[name] = value;
    assert.throws(bounds, new RegExp(`Invalid ${name}`));
    process.env[name] = previous;
  }
});
