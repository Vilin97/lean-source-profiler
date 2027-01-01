const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { buildDependencies, divide, guardMemory, merge } = require('../scripts/pool-shard.cjs');
const { parseHeader, Modules, importArtifacts } = require('../scripts/module-setup.cjs');
const { decodeCounts } = require('../scripts/work-profile.cjs');
const { summarize } = require('../scripts/whole-pool-summary.cjs');
const { normalizeProfile } = require('../out/model.js');

test('headers keep every import modifier and ignore comments', () => {
  assert.deepEqual(parseHeader('/- import A /- nested -/ -/\nmodule -- import B\nprelude\npublic import C.«D»\nmeta import E\npublic meta import F\nimport all G\n\n/-! import H -/\ntheorem x := 1'),
    { isModule: true, imports: [
      { name: 'C.D', importAll: false, isMeta: false, isExported: true }, { name: 'E', importAll: false, isMeta: true, isExported: false },
      { name: 'F', importAll: false, isMeta: true, isExported: true }, { name: 'G', importAll: true, isMeta: false, isExported: false }] });
  assert.deepEqual(parseHeader('import A\nimport B\n').imports.map(item => [item.name, item.isExported]), [['A', true], ['B', true]]);
  assert.deepEqual(parseHeader('/-- text -/ def importance := 1'), { isModule: false, imports: [] });
});

async function sources(t, files) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pool-shard-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), text);
  }
  return root;
}

test('import artifacts follow public imports, and private data follows only import all', async t => {
  const root = await sources(t, {
    'Top.lean': 'module\nimport A\nimport all B\nimport Lean', 'A.lean': 'module\npublic import C\nimport D\nmeta import M', 'B.lean': 'module\nimport D\nimport all E',
    'C.lean': 'module', 'D.lean': 'module', 'E.lean': 'module', 'M.lean': 'module', 'Old.lean': 'import A',
    '.lake/packages/dep/Dep.lean': 'module', 'Uses.lean': 'module\npublic import Dep\npublic import LeanPoolLinters.X', 'scripts/ci/LeanPoolLinters/X.lean': 'module' });
  const modules = new Modules(root), parts = name => Object.fromEntries(Object.entries(importArtifacts(modules, name)).map(([key, value]) => [key, value[0].length]));
  // D is private to A, but `import all B` shows B's own imports; Lean itself is not a Lake module.
  assert.deepEqual(parts('Top'), { A: 2, B: 3, C: 2, D: 2, E: 3 });
  // A file outside the module system sees everything, private data included.
  assert.deepEqual(parts('Old'), { A: 3, C: 3, D: 3, M: 3 });
  const uses = importArtifacts(modules, 'Uses');
  assert.equal(uses.Dep[0][0], path.join(root, '.lake/packages/dep/.lake/build/lib/lean/Dep.olean'));
  assert.equal(uses['LeanPoolLinters.X'][1][1], path.join(root, '.lake/build/lib/lean/LeanPoolLinters/X.ir'));
  assert.throws(() => importArtifacts(modules, 'Absent'), /No source/);
});

test('only dependencies that nobody compiled are built before the captures', async t => {
  const root = await sources(t, {
    'Pool/A.lean': 'module\npublic import Pool.B\nimport Dep.Saved\nimport Lean', 'Pool/B.lean': 'module\nmeta import Dep.New', 'Pool/C.lean': 'import Dep.Saved',
    '.lake/packages/dep/Dep/Saved.lean': 'module\nimport Dep.Inner', '.lake/packages/dep/Dep/New.lean': 'module\nimport Dep.Other',
    '.lake/packages/dep/.lake/build/lib/lean/Dep/Saved.olean': '',
    'lake': '#!/bin/sh\necho "$@" >> calls\nexit 1' });
  await fs.chmod(path.join(root, 'lake'), 0o755);
  const build = (...names) => buildDependencies(root, new Modules(root), names.map(name => ({ path: `Pool/${name}.lean` })), path.join(root, 'lake'));
  assert.deepEqual(build('C'), []);
  await assert.rejects(fs.access(path.join(root, 'calls')), 'Lake does not run without need');
  // B is in another share, but A loads what B imports. A failed build leaves the verdict to the captures.
  assert.deepEqual(build('A', 'C'), ['Dep.New']);
  assert.equal(await fs.readFile(path.join(root, 'calls'), 'utf8'), 'build +Dep.New\n');
});

test('division assigns each file once and evens out the cost', () => {
  const projects = ['A', 'B', 'C'].map((name, p) => ({ name, files: Array.from({ length: 50 }, (_, i) => ({ id: String(50 * p + i), path: name + i })) }));
  const seconds = new Map(projects.flatMap(p => p.files).map((file, i) => [file.path, 1 + i % 7]));
  const shards = divide(projects, seconds, 4), ids = shards.flatMap(shard => shard.ids);
  assert.equal(ids.length, 150);
  assert.equal(new Set(ids).size, 150);
  const costs = shards.map(shard => shard.seconds);
  assert.ok(Math.max(...costs) < 1.2 * Math.min(...costs), costs.join(' '));
  assert.equal(divide(projects, seconds, 1000).length, 150);
});

test('a capture is stopped only while memory is short, and one at a time', async () => {
  let free = 5, stops = [];
  const guard = guardMemory(async () => free, async reason => { stops.push(reason); return { pid: 1, bytes: 3 }; }, 2, 10);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(stops.length, 0);
  free = 1;
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(stops.length, 1, 'the memory of the first is still being freed');
  free = 5;
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(guard.stopped(), 1);
  guard.end(); free = 1;
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(stops.length, 1, 'nothing is stopped after the end');
});

test('count recordings keep instructions, heartbeats and stacks per phase', () => {
  const words = [3 << 8 | 1, 10, 5, 3 << 8 | 2, 20, 7, 3 << 8 | 2, 20, 8, 2 << 8 | 6, 9];
  const data = Buffer.alloc(4 * words.length + 64);
  words.forEach((word, i) => data.writeUInt32LE(word, 4 * i));
  [0, 100, 400, 1000, 0, 1e6, 3e6, 9e6].forEach((value, i) => data.writeBigUInt64LE(BigInt(value), 4 * words.length + 8 * i));
  const [header, imports, frontend] = decodeCounts(data, pc => pc === 10 ? 'Load dependencies' : 'Kernel type checking');
  assert.deepEqual([header.instructions, imports.instructions, frontend.instructions, frontend.cpuMs], [100, 300, 600, 6]);
  assert.deepEqual(imports.stacks, [['Load dependencies', 1, 5]]);
  assert.deepEqual(frontend.stacks, [['Kernel type checking', 2, 15], ['', 1, 9]]);
  assert.equal(frontend.truncated, 1);
  data.writeUInt32LE(1 << 8, 0);
  assert.throws(() => decodeCounts(data, () => ''), /Invalid count sample/);
});

const file = '/pool/LeanPool/A.lean';
const at = (line, end) => ({ file, start: { line, character: 0 }, end: { line: end, character: 9 } });
const profile = () => normalizeProfile({ schemaVersion: 1, sourceFile: file, sourceText: '0123456789\n'.repeat(12), leanVersion: '4.36.0', elapsedMs: 10, nodes: [],
  declarations: [{ name: 'a', source: at(0, 1) }, { name: 'm1', source: at(4, 4) }, { name: 'm2', source: at(5, 5) }, { name: 'S', source: at(8, 9) }, { name: 'S.x', source: at(9, 9) }] });
const phases = instructions => ['Header and plugins', 'Imports', 'Frontend'].map((name, i) => ({ name, instructions: instructions[i], samples: 0, truncated: 0, stacks: [] }));

test('commands charge the declarations they define and all parts add up to the file', () => {
  const commands = [[[0, 0, 1, 9], 10, 1], [[2, 0, 2, 5], 20, 2], [[3, 0, 6, 3], 40, 4], [[8, 0, 9, 9], 80, 8], [null, 160, 16]];
  const counts = { commands, linters: [['one', 5, 100], ['two', 5, 200]], phases: phases([1, 1000, 500]) };
  const summary = summarize(profile(), { id: '0', path: 'LeanPool/A.lean' }, counts), cost = name => { const g = summary.children.find(item => item.name === name); return [g.instructions, g.heartbeats]; };
  assert.deepEqual(cost('a'), [10, 1]);
  assert.deepEqual(cost('m1'), [40, 4], 'a mutual block goes to its first declaration');
  assert.deepEqual(cost('S'), [80, 8], 'a structure is charged, not its field');
  assert.deepEqual(cost('Other source scopes'), [180, 18]);
  assert.deepEqual(cost('Linters'), [10, 300]);
  assert.deepEqual([summary.instructions, summary.heartbeats], [1501, 331]);
  for (const key of ['instructions', 'heartbeats']) assert.equal(summary.children.reduce((sum, item) => sum + (item[key] || 0), 0), summary[key]);
});

test('without a hardware counter only heartbeats are reported', () => {
  const summary = summarize(profile(), { id: '0', path: 'LeanPool/A.lean' }, { commands: [[[0, 0, 1, 9], 0, 7]], linters: [], phases: phases([0, 0, 0]) });
  assert.equal(summary.heartbeats, 7);
  assert.equal('instructions' in summary, false);
  assert.ok(summary.children.every(item => !('instructions' in item)));
  assert.equal('heartbeats' in summarize(profile(), { id: '0', path: 'LeanPool/A.lean' }), false);
});

async function shares(t) {
  const root = await sources(t, {}), plans = path.join(root, 'plan'), parts = path.join(root, 'parts');
  const names = ['A', 'B', 'C'].map((name, i) => ({ id: String(i), path: `LeanPool/P/${name}.lean`, sha256: 's' + i, lines: 1 }));
  const write = async (name, value) => { await fs.mkdir(path.dirname(name), { recursive: true }); await fs.writeFile(name, JSON.stringify(value)); };
  await write(path.join(plans, 'inventory.json'), { commit: 'c', profilerCommit: 'p', files: 3, countMode: 'x', configurationMode: 'native-lake', excluded: [], projects: [{ name: 'P', lines: 3, files: names }] });
  await write(path.join(plans, 'shards.json'), [{ ids: ['0', '2'] }, { ids: ['1'] }]);
  await write(path.join(plans, 'run.json'), { startedAt: '2026-12-30T00:00:00Z' });
  async function share(index, ids, errors = [], changes = {}, summaries = {}) {
    const files = {};
    for (const id of ids) {
      const target = path.join(parts, String(index), 'full/summaries', id + '.json');
      await write(target, { id, path: names[id].path, heartbeats: 1, leanVersion: '4.36.0', source: '', children: [], work: {}, ...summaries[id] });
      files[id] = createHash('sha256').update(await fs.readFile(target)).digest('hex');
    }
    await write(path.join(parts, String(index), 'shard.json'), { index, commit: 'c', profilerCommit: 'p', files, errors, ...changes });
  }
  return { share, output: path.join(root, 'out'), join: () => merge(plans, parts, path.join(root, 'out')) };
}

test('merging accepts complete shares and names the files that failed', async t => {
  const pool = await shares(t);
  await pool.share(0, ['0', '2']);
  await pool.share(1, [], [{ path: 'LeanPool/P/B.lean', reason: 'memory', error: '/private/path' }]);
  assert.equal((await pool.join()).files, 2);
  const coverage = JSON.parse(await fs.readFile(path.join(pool.output, 'final-coverage.json')));
  assert.deepEqual([coverage.expected, coverage.successful, coverage.failedFiles], [3, 2, [{ path: 'LeanPool/P/B.lean', error: 'Capture stopped at the memory limit.' }]]);
});

test('a file that cannot be counted keeps its times, but not many may lack counts', async t => {
  const pool = await shares(t);
  t.after(() => { delete process.env.LEAN_POOL_PROFILE_MAX_UNCOUNTED_FILES; });
  const reason = 'Its single-threaded compilation failed.';
  await pool.share(0, ['0', '2'], [], {}, { 2: { heartbeats: undefined, uncounted: reason } });
  await pool.share(1, ['1']);
  process.env.LEAN_POOL_PROFILE_MAX_UNCOUNTED_FILES = '0';
  await assert.rejects(pool.join(), /1 files could not be counted/);
  delete process.env.LEAN_POOL_PROFILE_MAX_UNCOUNTED_FILES;
  await pool.share(0, ['0', '2'], [], {}, { 2: { heartbeats: undefined, uncounted: reason } });
  await pool.share(1, ['1']);
  assert.deepEqual([(await pool.join()).uncounted], [1]);
  const coverage = JSON.parse(await fs.readFile(path.join(pool.output, 'final-coverage.json')));
  assert.deepEqual([coverage.successful, coverage.uncountedFiles], [3, [{ path: 'LeanPool/P/C.lean', reason }]]);
  await pool.share(0, ['0', '2'], [], {}, { 2: { heartbeats: undefined } });
  await assert.rejects(pool.join(), /Not counted: LeanPool\/P\/C.lean/);
});

test('merging refuses missing, changed and foreign shares', async t => {
  const missing = await shares(t);
  await missing.share(0, ['0']); await missing.share(1, ['1']);
  await assert.rejects(missing.join(), /ENOENT|Missing or changed summary/);
  const foreign = await shares(t);
  await foreign.share(0, ['0', '2'], [], { commit: 'other' }); await foreign.share(1, ['1']);
  await assert.rejects(foreign.join(), /belongs to another recording/);
  const changed = await shares(t);
  await changed.share(0, ['0', '2'], [], { files: { 0: 'x', 2: 'y' } }); await changed.share(1, ['1']);
  await assert.rejects(changed.join(), /Missing or changed summary/);
});

test('the work report shares counted totals over their stacks', () => {
  const code = `
import json, sys
sys.path.insert(0, 'scripts')
from work_report import assignments
work = json.loads(sys.argv[1])
print(json.dumps([row for row in assignments(work) if row[0] != 'wall']))`;
  const counts = { heartbeats: 100, phases: [{ name: 'Header and plugins', instructions: 5, samples: 0, truncated: 0, stacks: [] },
    { name: 'Imports', instructions: 60, samples: 2, truncated: 0, stacks: [['Load dependencies', 2, 9]] },
    { name: 'Frontend', instructions: 900, samples: 3, truncated: 1, stacks: [['Tactic execution', 2, 30], ['', 1, 10]] }] };
  const rows = JSON.parse(execFileSync('python3', ['-c', code, JSON.stringify({ wall: [], counts })], { cwd: path.join(__dirname, '..'), encoding: 'utf8' }));
  assert.deepEqual(rows, [['instructions', 'Header and plugins/No samples', 5, 0], ['instructions', 'Imports/Load dependencies', 60, 2],
    ['instructions', 'Frontend/Tactic execution', 600, 2], ['instructions', 'Frontend/Unclassified', 300, 1],
    ['heartbeats', 'Frontend/Tactic execution', 75, 2], ['heartbeats', 'Frontend/Unclassified', 25, 1]]);
});

test('each measure has its own index and project files', async t => {
  const root = await sources(t, {});
  const code = `
import json, sys, pathlib
sys.path.insert(0, 'scripts')
from work_report import WorkReport
report = WorkReport()
cpu = [{"name": "Frontend", "cpuMs": 12.3456789, "samples": 1, "truncated": 1, "stacks": [["Parsing", 1]]}]
counts = {"heartbeats": 1234567, "phases": [{"name": "Frontend", "instructions": 0, "samples": 1, "truncated": 0, "stacks": [["Tactic execution", 1, 5]]}]}
report.add("P", "LeanPool/P/A.lean", {"wall": [["Frontend", 7]], "cpu": cpu, "counts": counts}, 7)
report.add("P", "LeanPool/P/B.lean", {"wall": [["Frontend", 7]], "cpu": cpu}, 7)
report.write(pathlib.Path(sys.argv[1]), "c", "now")`;
  execFileSync('python3', ['-c', code, root], { cwd: path.join(__dirname, '..') });
  const read = async name => JSON.parse(zlib.gunzipSync(await fs.readFile(path.join(root, 'data/work', name + '.json.gz'))));
  assert.deepEqual(await read('index'), { commit: 'c', completed: 'now', measures: ['cpu', 'heartbeats'] });
  assert.deepEqual(await read('cpu/index'), { commit: 'c', completed: 'now', keys: [['cpu', 'Frontend/Parsing']], projects: [['P', [[0, 24.691, 2]], 2, 2]] });
  assert.deepEqual(await read('heartbeats/0'), ['c', [['LeanPool/P/A.lean', [[0, 1234600, 1]], 0], ['LeanPool/P/B.lean', [], 0]]]);
});
