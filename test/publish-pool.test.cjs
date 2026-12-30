const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { gzipSync, gunzipSync } = require('node:zlib');
const { execFileSync } = require('node:child_process');

const script = path.join(__dirname, '../scripts/publish-pool.py');
const describe = content => ({ bytes: content.length, sha256: createHash('sha256').update(content).digest('hex') });
const identity = ['-c', 'user.name=Profile Test', '-c', 'user.email=profile@example.invalid'];

async function site(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'publish-pool-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = (directory, ...args) => execFileSync('git', [...identity, ...args], { cwd: path.join(root, directory), encoding: 'utf8' }).trim();
  const write = async (name, content) => { await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true }); await fs.writeFile(path.join(root, name), content); };
  await write('seed/docs/pool/manifest.json', JSON.stringify({ completedAt: '2026-12-01T00:00:00Z' }));
  await write('seed/docs/pool/app.js', 'viewer');
  await write('seed/docs/pool/data/files/old.json.gz', 'old');
  git('seed', 'init', '-q', '-b', 'main'); git('seed', 'add', '.'); git('seed', 'commit', '-qm', 'seed');
  execFileSync('git', ['clone', '-q', '--bare', 'seed', 'remote.git'], { cwd: root });
  execFileSync('git', ['clone', '-q', '--no-local', '--depth', '1', 'file://' + path.join(root, 'remote.git'), 'checkout'], { cwd: root });
  const file = gzipSync('{"source":"x"}'), overview = gzipSync('{"files":{}}');
  await write('export/data/files/1.json.gz', file);
  await write('export/data/overview.json.gz', overview);
  await write('export/coverage.json', '{"result":"PASS"}');
  const manifest = { commit: 'a'.repeat(40), completedAt: '2026-12-30T00:00:00Z', fileCount: 1, overview: describe(overview), files: [{ id: '1', asset: 'data/files/1.json.gz', ...describe(file) }] };
  await write('export/manifest.json', JSON.stringify(manifest));
  const env = { ...process.env, GITHUB_REPOSITORY: 'o/r', GITHUB_OUTPUT: path.join(root, 'output') };
  for (const role of ['AUTHOR', 'COMMITTER']) Object.assign(env, { [`GIT_${role}_NAME`]: 'Profile Test', [`GIT_${role}_EMAIL`]: 'profile@example.invalid' });
  const run = (...args) => execFileSync('python3', [script, path.join(root, 'checkout'), path.join(root, 'unused'), '--export', path.join(root, 'export'), ...args], { encoding: 'utf8', env, stdio: 'pipe' });
  return { root, git, write, run, manifest, show: name => git('remote.git', 'show', 'main:docs/pool/' + name) };
}

test('publishing replaces the recording, keeps the viewer and happens once', async t => {
  const s = await site(t);
  assert.match(s.run(), /^Published [0-9a-f]{40}/);
  assert.deepEqual(s.git('remote.git', 'ls-tree', '-r', '--name-only', 'main').split('\n').sort(),
    ['app.js', 'coverage.json', 'data/files/1.json.gz', 'data/overview.json.gz', 'manifest.json'].map(name => 'docs/pool/' + name));
  assert.match(s.run(), /already published/);
  assert.match(await fs.readFile(path.join(s.root, 'output'), 'utf8'), /^commit=[0-9a-f]{40}\ncommit=\n$/);
  assert.equal(s.git('remote.git', 'rev-list', '--count', 'main'), '2');
});

test('a recording over the budget serves its files from the commit before', async t => {
  const s = await site(t);
  await s.write('export/data/files/1.json.gz', Buffer.alloc(5000, 7));
  Object.assign(s.manifest.files[0], describe(Buffer.alloc(5000, 7)));
  await s.write('export/manifest.json', JSON.stringify(s.manifest));
  s.run('--budget', '4000');
  const pinned = s.git('remote.git', 'rev-parse', 'main~1');
  assert.equal(JSON.parse(s.show('manifest.json')).files[0].asset, `https://raw.githubusercontent.com/o/r/${pinned}/docs/pool/data/files/1.json.gz`);
  const overview = execFileSync('git', ['show', 'main:docs/pool/data/overview.json.gz'], { cwd: path.join(s.root, 'remote.git') });
  assert.equal(JSON.parse(gunzipSync(overview)).fileAssetCommit, pinned);
  assert.doesNotMatch(s.git('remote.git', 'ls-tree', '-r', '--name-only', 'main'), /data\/files/);
  assert.match(s.git('remote.git', 'ls-tree', '-r', '--name-only', pinned), /data\/files\/1/);
});

test('publishing refuses changed assets and failed audits', async t => {
  const s = await site(t);
  await s.write('export/data/files/1.json.gz', 'changed');
  assert.throws(() => s.run(), /Changed asset/);
  await s.write('export/coverage.json', '{"result":"FAIL"}');
  assert.throws(() => s.run(), /Only an audited recording/);
  assert.equal(s.git('remote.git', 'rev-list', '--count', 'main'), '1');
});

test('only successful runs of the pool’s own main branch are considered', () => {
  const run = (id, changes = {}) => ({ id, conclusion: 'success', head_branch: 'main', event: 'schedule', created_at: '2026-12-30T0' + id, head_repository: { full_name: 'LeanPool/lean-pool' }, ...changes });
  const runs = [run(1), run(2), run(3, { conclusion: 'failure' }), run(4, { event: 'pull_request' }), run(5, { head_repository: { full_name: 'x/lean-pool' } }), run(6, { head_branch: 'b' }), run(7, { head_repository: null })];
  const code = `import importlib.util,json,sys
spec=importlib.util.spec_from_file_location('p',sys.argv[1]);p=importlib.util.module_from_spec(spec);spec.loader.exec_module(p)
runs=json.loads(sys.argv[2]);print([r['id'] for r in p.candidates(runs)], [r['id'] for r in p.candidates(runs,1)], p.candidates(runs,2))`;
  assert.equal(execFileSync('python3', ['-c', code, script, JSON.stringify(runs)], { encoding: 'utf8' }).trim(), '[2, 1] [2] []');
});
