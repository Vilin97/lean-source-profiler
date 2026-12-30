const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function viewer(data) {
  const elements = new Map();
  const context = vm.createContext({
    document: { getElementById(id) { if (!elements.has(id)) elements.set(id, {}); return elements.get(id); } },
    ResizeObserver: class { observe() {} },
    data,
  });
  const script = fs.readFileSync(path.join(__dirname, '../docs/pool/app.js'), 'utf8').replace(/\nrefresh\(\);\s*$/, '\n');
  vm.runInContext(script, context);
  vm.runInContext('overview=data;root=buildTree(data);current=root;', context);
  return context;
}

const data = {
  name: 'LeanPool', inventory: [{ name: 'Example', files: 3, lines: 999 }, { name: 'Basic', files: 1, lines: 999 }],
  files: {
    'LeanPool/Example/Sub/A.lean': { id: '1', lines: 10, value: 20, sourceValue: 12 },
    'LeanPool/Example/Sub/B.lean': { id: '2', lines: 4, value: 8, sourceValue: 2 },
    'LeanPool/Example/Empty.lean': { id: '3', lines: 0, value: 1, sourceValue: 0 },
    'LeanPool/Basic.lean': { id: '4', lines: 2, value: 3, sourceValue: 1 },
  },
};

test('pool LOC aggregates each file once through folders, projects and root modules', () => {
  const context = viewer(data);
  const root = vm.runInContext('root', context);
  assert.equal(root.lines, 16);
  assert.equal(root.sourceValue, 15);
  const project = root.children.find(node => node.name === 'Example');
  assert.equal(project.lines, 14);
  assert.equal(project.completed, 3);
  assert.equal(project.children.find(node => node.kind === 'folder').lines, 14);
  assert.equal(root.children.find(node => node.name === 'Basic').lines, 2);
  vm.runInContext('metric="lines";', context);
  assert.equal(vm.runInContext('formatValue(weight(root))', context), '16 LOC');
  assert.equal(vm.runInContext('formatValue(0)', context), '0 LOC');
});

test('LOC stops at files even after timing declarations have loaded', () => {
  const context = viewer(data);
  vm.runInContext('file=findFile("LeanPool/Example/Sub/A.lean");file.loaded=true;file.children=[{kind:"declaration",name:"a",sourceValue:12,parent:file,file,children:[]}];metric="lines";', context);
  assert.equal(vm.runInContext('childrenOf(file).length', context), 0);
  vm.runInContext('metric="sourceValue";', context);
  assert.equal(vm.runInContext('childrenOf(file).length', context), 1);
  assert.equal(vm.runInContext('formatValue(weight(root))', context), '15.00 ms');
  assert.equal(vm.runInContext('sourceFile(file.children[0])===file', context), true);
});

test('pool dropdown offers LOC in place of frontend time', () => {
  const html = fs.readFileSync(path.join(__dirname, '../docs/pool/index.html'), 'utf8');
  assert.match(html, /<option value="lines">LOC<\/option>/);
  assert.doesNotMatch(html, /<option value="value">/);
});

test('public pool export derives physical LOC from audited source, preserving asset hashes', async t => {
  const fsp = require('node:fs/promises');
  const os = require('node:os');
  const { execFileSync } = require('node:child_process');
  const { gunzipSync } = require('node:zlib');
  const { createHash } = require('node:crypto');
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'pool-loc-export-'));
  t.after(() => fsp.rm(directory, { recursive: true, force: true }));
  const recording = path.join(directory, 'recording'), destination = path.join(directory, 'public');
  await fsp.mkdir(path.join(recording, 'full/summaries'), { recursive: true });
  const hash = value => createHash('sha256').update(value).digest('hex');
  const sources = ['', 'theorem a : True := by trivial\n', '-- comment\r\n\r\n', 'last line'];
  const entries = sources.map((source, id) => ({ id: String(id), path: `LeanPool/Example/F${id}.lean`, status: 'ok', sha256: hash(source) }));
  const writeJson = (relative, value) => fsp.writeFile(path.join(recording, relative), JSON.stringify(value));
  const session = { status: 'complete', files: entries, startedAt: '2026-10-19T00:00:00Z', completedAt: '2026-10-19T01:00:00Z', wallMs: 3600000 };
  const files = Object.fromEntries(entries.map(entry => [entry.path, { id: entry.id, path: entry.path, value: 1, sourceValue: 1 }]));
  await writeJson('inventory.json', { repository: directory, commit: 'source-fixture', profilerCommit: 'profiler-fixture', files: entries.length, projects: [{ name: 'Example', files: entries }] });
  await writeJson('full/overview.json', { name: 'LeanPool', session, files });
  await writeJson('final-coverage.json', { result: 'PASS' });
  for (const entry of entries) await writeJson(`full/summaries/${entry.id}.json`, { ...files[entry.path], source: sources[Number(entry.id)], children: [] });
  await fsp.writeFile(path.join(directory, 'LICENSE'), 'Fixture license\n');
  await fsp.writeFile(path.join(directory, 'NOTICE'), 'Fixture notice\n');
  await fsp.mkdir(path.join(directory, 'LeanPool/projects'), { recursive: true });
  execFileSync('python3', ['scripts/export-whole-pool.py', recording, destination], { cwd: path.join(__dirname, '..') });
  const manifest = JSON.parse(await fsp.readFile(path.join(destination, 'manifest.json'), 'utf8'));
  const compressed = await fsp.readFile(path.join(destination, 'data/overview.json.gz'));
  assert.equal(hash(compressed), manifest.overview.sha256);
  assert.equal(compressed.length, manifest.overview.bytes);
  const overview = JSON.parse(gunzipSync(compressed));
  assert.deepEqual(Object.values(overview.files).map(file => file.lines), [0, 1, 2, 1]);
  assert.deepEqual(manifest.files.map(file => file.lines), [0, 1, 2, 1]);
  for (const entry of manifest.files) {
    const asset = await fsp.readFile(path.join(destination, entry.asset));
    assert.equal(hash(asset), entry.sha256);
    assert.equal(JSON.parse(gunzipSync(asset)).source, sources[Number(entry.id)]);
  }
  execFileSync('python3', ['scripts/export-whole-pool.py', recording, destination, '--sources', 'https://example.com/c/'], { cwd: path.join(__dirname, '..') });
  assert.equal(JSON.parse(gunzipSync(await fsp.readFile(path.join(destination, 'data/overview.json.gz')))).sources, 'https://example.com/c/');
  assert.equal('source' in JSON.parse(gunzipSync(await fsp.readFile(path.join(destination, 'data/files/1.json.gz')))), false);
});

test('a file whose source is public elsewhere is shown with the source of the recorded revision', async () => {
  const context = viewer(data), asked = [];
  context.fetch = async url => { asked.push(url); return { ok: true, text: async () => 'one\n  two\n' }; };
  context.asset = {path:'LeanPool/Example/Sub/A.lean',lineEncoding:'pairs-v1',children:[{name:'a',kind:'declaration',children:[[2,3]]}]};
  await vm.runInContext('overview.sources="https://example.com/c/";api=async()=>asset;file=findFile(asset.path);loadFile(file)', context);
  assert.deepEqual(asked, ['https://example.com/c/LeanPool/Example/Sub/A.lean']);
  assert.equal(vm.runInContext('file.source', context), 'one\n  two\n');
  assert.equal(vm.runInContext('file.children[0].children[0].name', context), 'L2  two');
});

test('switching a declaration to LOC and reloading a line link selects its file', async () => {
  const context = viewer(data);
  vm.runInContext('file=findFile("LeanPool/Example/Sub/A.lean");file.loaded=true;file.source="source\\n";file.children=[{kind:"declaration",name:"a",sourceValue:12,parent:file,file,children:[]}];current=file.children[0];render=()=>{};$("metric").value="lines";$("metric").onchange();', context);
  assert.equal(vm.runInContext('current===file', context), true);
  context.location = { search: '?path=LeanPool/Example/Sub/A.lean&line=1' };
  context.URLSearchParams = URLSearchParams;
  await vm.runInContext('initialSelection(sequence)', context);
  assert.equal(vm.runInContext('current===file', context), true);
});

test('line pairs restore labels, timing and drill-down links alongside legacy files', async () => {
  for (const packed of [true,false]) {
    const context = viewer(data);
    const anchor = {name:'L2  example', kind:'line', line:2, value:1.125, sourceValue:1.125, children:[]};
    context.asset = {path:'LeanPool/Example/Sub/A.lean',source:'-- comment\r\n  example  \r\n',
      lineEncoding:packed?'pairs-v1':undefined,children:[{name:'a',kind:'declaration',children:packed?[[2,1.125]]:[anchor]}]};
    await vm.runInContext('api=async()=>asset;file=findFile(asset.path);loadFile(file)', context);
    assert.equal(vm.runInContext('file.children[0].children[0].parent===file.children[0]',context),true);
    assert.equal(vm.runInContext('file.children[0].children[0].file===file',context),true);
    const {file,parent,...line}=vm.runInContext('file.children[0].children[0]',context);
    assert.deepEqual(JSON.parse(JSON.stringify(line)),anchor);
  }
});

function workViewer() {
  const context = vm.createContext({});
  const script = fs.readFileSync(path.join(__dirname, '../docs/pool/work.js'), 'utf8').split('start().catch')[0];
  vm.runInContext(script,context);
  return context;
}
const names = nodes => Array.from(nodes, node => node.name);
const workKeys = [
  'Imports/Load dependencies',
  'Frontend/Term elaboration/Tactic execution/Environment lookup/Kernel type checking/Definitional equality',
  'Frontend/Environment lookup/Kernel type checking',
  'Frontend/Tactic execution/Simplification/Typeclass inference/Definitional equality',
];

test('each CPU path has one type of work and the most specific cost wins', () => {
  const {classify} = workViewer();
  const kind = value => classify(value.split('/'));
  assert.deepEqual(workKeys.map(kind), ['Imports','Kernel checking/Started by a tactic',
    'Kernel checking/Finished declarations','Elaboration/Typeclass inference']);
  assert.equal(kind('Frontend/Kernel type checking/Type inference'),'Kernel checking/Caller not recorded');
  assert.equal(kind('Frontend/Kernel type checking/Tactic execution'),'Kernel checking/Caller not recorded');
  assert.equal(kind('Frontend/Tactic execution/Simplification/Definitional equality'),'Elaboration/Unification');
  assert.equal(kind('Frontend/Tactic execution/Simplification'),'Elaboration/Simp');
  assert.equal(kind('Frontend/Tactic execution/Memory management'),'Elaboration/Other tactic work');
  assert.equal(kind('Frontend/Command elaboration'),'Elaboration/Other elaboration');
  assert.equal(kind('Frontend/Unclassified'),'Other');
  assert.equal(kind('Header and plugins/No samples'),'Other');
});

test('work waterfall partitions CPU by type, project, folder and file', () => {
  const context = workViewer();
  const kinds = [...workKeys.map(key => context.classify(key.split('/'))),undefined];
  const files = [['LeanPool/X/Sub/A.lean',[[1,6,3],[4,99,0]]],['LeanPool/X/B.lean',[[1,2,1],[0,5,2]]]];
  const projects = [['X',[[0,5,2],[1,8,4],[4,99,0]]],['Y',[[2,1,1],[3,4,2]]]];
  const pool = context.poolTree(projects,kinds);
  assert.equal(pool.ms,18);
  assert.equal(pool.samples,9);
  const check = node => {
    if (!node.children.length) return;
    assert.equal(node.children.reduce((sum,item) => sum+item.ms,0),node.ms);
    node.children.forEach(check);
  };
  check(pool);
  const project = pool.index.get('Kernel checking').index.get('Started by a tactic').index.get('X');
  context.addFiles(project,files,kinds,context.workOf(project));
  assert.equal(project.ms,8);
  assert.equal(pool.ms,18);
  assert.deepEqual(names(project.children),['Sub','B.lean']);
  check(pool);
  const scoped = context.addFiles(context.makeNode('X','project'),files,kinds);
  assert.equal(scoped.ms,13);
  assert.deepEqual(names(scoped.children),['Kernel checking','Imports']);
  check(scoped);
  assert.equal(context.fileTree(files[1],kinds).ms,7);
});

test('work finding names the largest cost and the places that hold half of it', () => {
  const context = workViewer();
  const kinds = ['Kernel checking/Started by a tactic','Kernel checking/Finished declarations','Imports'];
  const pool = context.poolTree([['A',[[0,30,1],[1,5,1],[2,10,1]]],['B',[[0,20,1],[2,10,1]]],['C',[[1,5,1],[2,10,1]]]],kinds);
  assert.equal(context.finding(pool,'project'),
    'Kernel checking is the largest cost, 66.7% of this CPU time. Half of it is in 1 of 3 projects: A.');
  assert.equal(context.finding(pool.index.get('Imports'),'project'),'Half of this time is in 2 of 3 projects: A and B.');
});

test('large snapshots pin only file requests to a recording commit', () => {
  const context = viewer(data);
  context.URL = URL;
  context.location = {href:'https://example.com/pool/'};
  const url = vm.runInContext('snapshotUrl',context);
  const commit = 'a'.repeat(40);
  assert.equal(url('data/files/0.json.gz', commit).href,
    'https://raw.githubusercontent.com/Vilin97/lean-source-profiler/'+commit+'/docs/pool/data/files/0.json.gz');
  assert.equal(url('data/files/0.json.gz', '../').origin, 'https://example.com');
  assert.equal(url('data/overview.json.gz', commit).origin, 'https://example.com');
});

test('weekly profile carries a project and file between source and work views', async () => {
  const context = viewer(data);
  context.URLSearchParams = URLSearchParams;
  context.location = {search:'?project=Example'};
  vm.runInContext('render=()=>{}',context);
  await vm.runInContext('initialSelection(sequence)',context);
  assert.equal(vm.runInContext('current.name',context),'Example');
  assert.equal(vm.runInContext('workLink(current)',context),'./?view=work&project=Example');
  const file = vm.runInContext('findFile("LeanPool/Example/Sub/A.lean")',context);
  const query = new URLSearchParams(context.workLink({kind:'line',parent:file,file}).split('?')[1]);
  assert.equal(query.get('project'),'Example');
  assert.equal(query.get('file'),file.path);
  assert.equal(vm.runInContext('workLink(root)',context),'./?view=work');
});

test('weekly explorer contains both views and keeps legacy work bookmarks', () => {
  const html=fs.readFileSync(path.join(__dirname,'../docs/pool/index.html'),'utf8');
  const ids=Array.from(html.matchAll(/\bid="([^"]+)"/g),match=>match[1]);
  assert.equal(ids.length,new Set(ids).size);
  for(const id of ['source-tools','work-tools','project','finding','flame','children','detail']) assert.ok(ids.includes(id));
  assert.doesNotMatch(html,/Elapsed time/);
  const old=fs.readFileSync(path.join(__dirname,'../docs/pool/work.html'),'utf8');
  const target=new URL('https://example.test/pool/work.html?focus=Type&step=A&step=B');
  let redirected;
  vm.runInNewContext(old.split('<script>')[1].split('</script>')[0],{URL,location:{
    href:target.href,search:target.search,replace:url=>{redirected=url;}
  }});
  assert.equal(redirected.pathname,'/pool/');
  assert.equal(redirected.searchParams.get('view'),'work');
  assert.deepEqual(redirected.searchParams.getAll('step'),['A','B']);
});

test('counted costs sum through folders and stop at declarations', () => {
  const counted = JSON.parse(JSON.stringify(data));
  Object.values(counted.files).forEach((file, i) => Object.assign(file, { instructions: 1e9 * (i + 1), heartbeats: 2e6 }));
  const context = viewer(counted);
  assert.deepEqual([vm.runInContext('root.instructions', context), vm.runInContext('root.heartbeats', context)], [1e10, 8e6]);
  vm.runInContext('metric="instructions"', context);
  assert.equal(vm.runInContext('formatValue(weight(root))', context), '10.00 G instructions');
  vm.runInContext('metric="heartbeats";file=findFile("LeanPool/Example/Sub/A.lean");file.children=[{kind:"declaration",name:"a",heartbeats:5000,file,parent:file,children:[{kind:"line"}]},{kind:"declaration",name:"b",sourceValue:3,file,parent:file,children:[]}];', context);
  assert.equal(vm.runInContext('formatValue(weight(root))', context), '8.00 K heartbeats', 'in the unit of maxHeartbeats');
  assert.equal(vm.runInContext('childrenOf(file).length', context), 1);
  assert.equal(vm.runInContext('childrenOf(file.children[0]).length', context), 0);
  assert.equal(vm.runInContext('visible({kind:"line",parent:file.children[0],file})===file.children[0]', context), true);
});

test('work view reads each measure from its own files', async () => {
  const context = workViewer(), asked = [];
  context.document = { getElementById: () => ({}) };
  const files = { 'data/work/cpu/index.json.gz': { keys: [['cpu', 'Imports/A']] }, 'data/work/heartbeats/index.json.gz': { keys: [['heartbeats', 'Frontend/Tactic execution']] } };
  context.files = path => { asked.push(path); return files[path]; };
  vm.runInContext('get=async path=>files(path);recording={measures:["cpu","heartbeats"]}', context);
  await context.choose('heartbeats');
  assert.deepEqual(Array.from(vm.runInContext('kinds', context)), ['Elaboration/Other tactic work']);
  assert.equal(vm.runInContext('format(2500000)', context), '2.50 K heartbeats');
  await context.choose('cpu');
  await context.choose('heartbeats');
  assert.deepEqual(asked, ['data/work/heartbeats/index.json.gz', 'data/work/cpu/index.json.gz'], 'read once');
});

test('work view still shows a recording with one set of files', async () => {
  const context = workViewer();
  context.document = { getElementById: () => ({}) };
  vm.runInContext('recording={keys:[["wall","Imports"],["cpu","Imports/A"]]}', context);
  await context.choose('cpu');
  assert.deepEqual(Array.from(vm.runInContext('kinds', context)), [undefined, 'Imports']);
  assert.equal(vm.runInContext('format(1500)', context), '1.50 s');
});
