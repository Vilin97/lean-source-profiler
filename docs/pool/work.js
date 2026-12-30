'use strict';

const $ = id => document.getElementById(id);
const duration = ms => ms >= 3600000 ? (ms/3600000).toFixed(2)+' h'
  : ms >= 60000 ? (ms/60000).toFixed(2)+' min' : ms >= 1000 ? (ms/1000).toFixed(2)+' s' : ms.toFixed(2)+' ms';
const percent = (part,total) => (total ? 100*part/total : 0).toFixed(1)+'%';
function scaled(n,unit) {
  for (const [scale,prefix] of [[1e12,'T'],[1e9,'G'],[1e6,'M'],[1e3,'K']]) if (n >= scale) return (n/scale).toFixed(2)+' '+prefix+' '+unit;
  return Math.round(n).toLocaleString()+' '+unit;
}
// What bar widths can measure. The recording says which of these it has.
const measures = {
  cpu:{label:'CPU time',name:'CPU time',format:duration,
    how:'Widths show CPU time added over all threads and files. The bars below each bar add up to it. This is not how long a parallel build takes.',
    sampling:'The profiler records what Lean is running about every 10 ms of CPU time.'},
  instructions:{label:'CPU instructions',name:'CPU instructions',format:n => scaled(n,'instructions'),
    how:'Widths show CPU instructions from a second compilation of each file, without tracing and on one thread. The totals hardly change with the machine’s speed or load.',
    sampling:'The profiler records what Lean is running once every 50 million instructions.'},
  heartbeats:{label:'Heartbeats',name:'heartbeats',format:n => scaled(n/1000,'heartbeats'),
    how:'Widths show Lean heartbeats, in the unit of maxHeartbeats, from a second compilation of each file without tracing and on one thread. Lean counts memory allocations as heartbeats. Loading imports has none. File totals repeat almost exactly.',
    sampling:'Heartbeats are divided over types of work by samples of what Lean is running.'}
};
let measure = 'cpu';
const format = value => measures[measure].format(value);
const largestFirst = nodes => [...nodes].sort((a,b) => b.ms-a.ms);

const about = {
  'Kernel checking':'Lean’s trusted core checks a proof or definition. Proofs by computation are expensive here.',
  'Kernel checking/Started by a tactic':'A tactic called the kernel while building a proof, as decide +kernel does.',
  'Kernel checking/Finished declarations':'No tactic is on the recorded stack. Every completed proof and definition gets this check. A check that a tactic sent to another thread also lands here.',
  'Kernel checking/Caller not recorded':'The recorded stack does not show what asked for the check. Very deep stacks are cut off.',
  'Elaboration':'Lean turns source text into complete terms and proofs.',
  'Elaboration/Unification':'Deciding whether two expressions match (isDefEq), outside typeclass inference.',
  'Elaboration/Typeclass inference':'Searching for instances, including unification during the search.',
  'Elaboration/Simp':'Rewriting by simp, without its unification and instance search.',
  'Elaboration/Other tactic work':'Tactics, without the unification, instance search, simp and kernel checks they start.',
  'Elaboration/Other elaboration':'Terms, commands, macros and linters.',
  'Imports':'Loading the compiled files that each file depends on, mostly Mathlib. Every file repeats this.',
  'Compilation':'Generating code for definitions.',
  'Parsing':'Reading source text into syntax.',
  'Other':'File headers, plugins and samples without a recognized Lean function.'
};
const tactics = ['Tactic execution','Simplification','Grind'];
const elaboration = ['Term elaboration','Command elaboration','Elaboration','Synthetic metavariables','Macro expansion'];
let recording, report, kinds, root, current, scope, coverage, sequence = 0;
const loaded = new Map();

// Each sample gets one type of work, so siblings add up to their parent.
// The most specific cost wins: a check inside a tactic is kernel work, and
// unification inside an instance search is typeclass inference.
function classify([phase,...stack]) {
  if (phase === 'Imports') return 'Imports';
  if (phase !== 'Frontend') return 'Other';
  const any = names => names.some(name => stack.includes(name));
  const kernel = stack.indexOf('Kernel type checking');
  if (kernel >= 0) {
    const callers = stack.slice(0,kernel);
    if (callers.some(name => tactics.includes(name))) return 'Kernel checking/Started by a tactic';
    return 'Kernel checking/'+(callers.length ? 'Finished declarations' : 'Caller not recorded');
  }
  if (any(['Typeclass inference'])) return 'Elaboration/Typeclass inference';
  if (any(['Definitional equality'])) return 'Elaboration/Unification';
  if (any(['Simplification'])) return 'Elaboration/Simp';
  if (any(tactics)) return 'Elaboration/Other tactic work';
  if (any(['Compilation'])) return 'Compilation';
  if (any(['Parsing'])) return 'Parsing';
  return any(elaboration) ? 'Elaboration/Other elaboration' : 'Other';
}

function makeNode(name,kind,parent) {
  return {name,kind,parent,ms:0,samples:0,children:[],index:new Map()};
}

function child(parent,name,kind) {
  let node = parent.index.get(name);
  if (!node) {
    node = makeNode(name,kind,parent);
    parent.index.set(name,node);
    parent.children.push(node);
  }
  return node;
}

function descend(node,kind) {
  for (const name of kind.split('/')) node = child(node,name,'work');
  return node;
}

function charge(node,ms,samples,stop) {
  for (;node !== stop;node = node.parent) {
    node.ms += ms;
    node.samples += samples;
  }
}

function poolTree(projects,kinds) {
  const top = makeNode('LeanPool','pool');
  projects.forEach(([name,rows],shard) => {
    for (const [key,ms,samples] of rows) {
      if (!kinds[key]) continue;
      const node = child(descend(top,kinds[key]),name,'project');
      node.shard = shard;
      charge(node,ms,samples);
    }
  });
  return top;
}

// Without `only`, group the files of a project scope by type of work. With
// it, fill a project bar whose own time is already counted.
function addFiles(top,files,kinds,only) {
  for (const [path,rows] of files) {
    const pieces = path.split('/').slice(1);
    for (const [key,ms,samples] of rows) {
      if (!kinds[key] || only && kinds[key] !== only) continue;
      let node = only ? top : descend(top,kinds[key]);
      for (const folder of pieces.slice(1,-1)) node = child(node,folder,'folder');
      node = child(node,pieces.at(-1),'file');
      node.path = path;
      charge(node,ms,samples,only ? top : undefined);
    }
  }
  return top;
}

function fileTree([path,rows],kinds) {
  const top = makeNode(path.split('/').at(-1),'file');
  top.path = path;
  for (const [key,ms,samples] of rows) if (kinds[key]) charge(descend(top,kinds[key]),ms,samples);
  return top;
}

function ancestry(node) {
  const list = [];
  for (;node;node = node.parent) list.unshift(node);
  return list;
}

function workOf(node) {
  return ancestry(node).filter(item => item.kind === 'work').map(item => item.name).join('/');
}

function owners(node,kind,found = new Map()) {
  for (const item of node.children) {
    if (item.kind === kind) {
      const name = item.path || item.name;
      found.set(name,(found.get(name) || 0)+item.ms);
    } else owners(item,kind,found);
  }
  return found;
}

// Name the largest cost here and the places that hold half of it.
function finding(node,placeKind) {
  const work = largestFirst(node.children.filter(item => item.kind === 'work'))[0];
  const subject = work || node;
  const first = work ? work.name+' is the largest cost, '+percent(work.ms,node.ms)+' of '+(measure === 'cpu' ? 'this CPU time. ' : 'these '+measures[measure].name+'. ') : '';
  const places = [...owners(subject,placeKind)].filter(([,ms]) => ms > 0).sort((a,b) => b[1]-a[1]);
  if (places.length < 2) return first.trim();
  let count = 0;
  for (let sum = 0;count < places.length && sum < subject.ms/2;count++) sum += places[count][1];
  const named = places.slice(0,Math.min(count,3)).map(([name]) => name.split('/').at(-1));
  const names = count > 3 ? named.join(', ')+' and '+(count-3).toLocaleString()+' more'
    : named.length > 1 ? named.slice(0,-1).join(', ')+' and '+named.at(-1) : named[0];
  return first+(work ? 'Half of it' : measure === 'cpu' ? 'Half of this time' : 'Half of these '+measures[measure].name)+' is in '+count.toLocaleString()+' of '+places.length.toLocaleString()+' '+placeKind+'s: '+names+'.';
}

function element(tag,text,className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

async function get(path) {
  const response = await fetch(new URL(path,globalThis.recording || location.href),{cache:'no-store'});
  if (!response.ok) throw Error('Cannot read the work recording. Reload after the publication finishes.');
  return new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).json();
}

// Each measure has its own files. A recording made before December 30, 2026 has one set.
async function workFile(measure,name) {
  const path = 'data/work/'+(recording.measures ? measure+'/' : '')+name+'.json.gz';
  if (!loaded.has(path)) loaded.set(path,await get(path));
  return loaded.get(path);
}

async function filesOf(shard) {
  const [commit,files] = await workFile(measure,shard);
  if (commit !== report.commit) throw Error('Snapshot changed. Please reload.');
  return files;
}

async function expand(node) {
  if (node.kind !== 'project' || node.shard === undefined || node.children.length) return;
  const files = await filesOf(node.shard);
  if (!node.children.length) addFiles(node,files,kinds,workOf(node));
}

function tip(event,node) {
  const tooltip = $('tooltip');
  tooltip.textContent = node.name+'\n'+format(node.ms)+' · '+percent(node.ms,root.ms)+' of '+root.name+'\n'+
    (node.kind === 'work' ? about[workOf(node)] : node.kind+' · '+node.samples.toLocaleString()+' samples');
  tooltip.hidden = false;
  tooltip.style.left = Math.min(event.clientX+12,innerWidth-320)+'px';
  tooltip.style.top = Math.min(event.clientY+14,innerHeight-130)+'px';
}

function drawFlame() {
  const chart = $('flame');
  chart.replaceChildren();
  let deepest = 0;
  function draw(node,left,width,level) {
    if (chart.clientWidth*width/100 < 3 || level > 6 || node.ms <= 0) return;
    deepest = Math.max(deepest,level);
    const label = node.name+' · '+format(node.ms)+' · '+percent(node.ms,root.ms);
    const button = element('button',label);
    button.dataset.kind = node.kind;
    button.setAttribute('aria-label',node.kind+' '+label);
    button.style.cssText = `left:${left}%;width:calc(${width}% - 2px);top:${level*36}px`;
    button.onclick = () => navigate(node);
    button.onmousemove = event => tip(event,node);
    button.onmouseleave = () => { $('tooltip').hidden = true; };
    chart.append(button);
    for (const item of largestFirst(node.children)) {
      const share = width*item.ms/node.ms;
      draw(item,left,share,level+1);
      left += share;
    }
  }
  if (current.ms > 0) draw(current,0,100,0);
  else chart.append(element('p','No '+measures[measure].name+' '+(measure === 'cpu' ? 'was' : 'were')+' recorded here.'));
  chart.style.height = (deepest+1)*36+'px';
}

function renderList() {
  const filter = $('search').value.toLowerCase(), list = $('children');
  list.replaceChildren();
  for (const node of largestFirst(current.children)) {
    if (!node.name.toLowerCase().includes(filter)) continue;
    const button = element('button',undefined,'row'), label = element('span',node.name,'label');
    label.append(element('small',node.kind === 'work' ? about[workOf(node)]
      : (node.path ? node.path+' · ' : '')+node.samples.toLocaleString()+' samples'));
    button.append(label,element('span',format(node.ms)+' · '+percent(node.ms,current.ms),'time'));
    button.onclick = () => navigate(node);
    list.append(button);
  }
  if (!list.children.length) list.append(element('p','No child entries for this selection.','muted'));
  const next = current.children[0]?.kind;
  $('children-title').textContent = next === 'work' ? 'Types of work' : next === 'project' ? 'Projects' : 'Within '+current.name;
}

// The selection decides which project or file the other views should open.
function place() {
  const path = ancestry(current);
  const project = scope.project || path.find(node => node.kind === 'project')?.name || '';
  return {project,file:scope.file || (current.kind === 'file' ? current.path : '')};
}

function workLink({project,file},steps = []) {
  const query = new URLSearchParams({view:'work'});
  if (measure !== 'cpu') query.set('measure',measure);
  if (project) query.set('project',project);
  if (file) query.set('file',file);
  for (const step of steps) query.append('step',step);
  return './?'+query;
}

function link(text,href) {
  const anchor = element('a',text), line = element('p');
  anchor.href = href;
  line.append(anchor);
  return line;
}

function renderDetail() {
  const detail = $('detail'), {project,file} = place(), work = workOf(current);
  detail.replaceChildren(element('h2',current.name));
  if (work) detail.append(element('p',about[work]));
  detail.append(element('p',format(current.ms)+(measure === 'cpu' ? ' of CPU time' : '')+', from '+current.samples.toLocaleString()+' samples.'));
  if (project && !scope.project) detail.append(link('All work in '+project,workLink({project})));
  if (file && !scope.file) detail.append(link('All work in this file',workLink({project,file})));
  if (project) detail.append(link(file ? 'Open this file in Source files' : 'Open '+project+' in Source files',$('source').href));
  detail.append(element('h2','How to read this'),
    element('p',measures[measure].how),
    element('p',measures[measure].sampling+' Each sample counts as one type of work. Kernel checking comes first, then typeclass inference, unification, simp and other tactics. Files with few samples have rough shares.'));
}

function render() {
  $('tooltip').hidden = true;
  $('progress').textContent = coverage;
  $('progress').className = '';
  const crumbs = [], path = ancestry(current);
  if (scope.project) crumbs.push(['LeanPool',() => open({})]);
  if (scope.file) crumbs.push([scope.project,() => open({project:scope.project})]);
  for (const node of path) crumbs.push([node.name,() => navigate(node)]);
  $('breadcrumbs').replaceChildren(...crumbs.flatMap(([name,action],i) => {
    const button = element('button',name);
    button.onclick = action;
    return i ? [element('span','/'),button] : [button];
  }));
  $('selection').replaceChildren(element('strong',current.name),
    element('span',format(current.ms)+' · '+percent(current.ms,root.ms)+' of '+measures[measure].name+' in '+root.name));
  const placeKind = scope.project || path.some(node => node.kind === 'project') ? 'file' : 'project';
  $('finding').textContent = finding(current,placeKind);
  const url = workLink(scope,path.slice(1).map(node => node.name));
  history.replaceState(null,'',url);
  $('work').href = url;
  const {project,file} = place();
  $('source').href = file ? './?path='+encodeURIComponent(file) : project ? './?project='+encodeURIComponent(project) : './';
  $('project').value = scope.project || '';
  drawFlame();
  renderList();
  renderDetail();
}

async function navigate(node) {
  const request = ++sequence;
  try {
    await expand(node);
    if (request !== sequence) return;
    current = node;
    $('search').value = '';
    render();
  } catch (error) { if (request === sequence) failed(error); }
}

async function open({project = '',file = '',steps = []}) {
  const request = ++sequence;
  try {
    let top;
    if (project) {
      const shard = report.projects.findIndex(([name]) => name === project);
      if (shard < 0) throw Error('Project is absent from this snapshot: '+project);
      const files = await filesOf(shard);
      const entry = file && files.find(([path]) => path === file);
      if (file && !entry) throw Error('File is absent from this snapshot: '+file);
      top = entry ? fileTree(entry,kinds) : addFiles(makeNode(project,'project'),files,kinds);
    } else top = poolTree(report.projects,kinds);
    let selected = top;
    for (const step of steps) {
      const next = selected.index.get(step);
      if (!next) break;
      await expand(next);
      selected = next;
    }
    if (request !== sequence) return;
    root = top;
    current = selected;
    scope = {project,file};
    $('search').value = '';
    render();
  } catch (error) { if (request === sequence) failed(error); }
}

function failed(error) {
  $('progress').textContent = error.message;
  $('progress').className = 'error';
}

async function choose(name) {
  // The page keeps showing the measure before until this one has arrived.
  report = recording.measures ? await workFile(name,'index') : recording;
  measure = name;
  kinds = report.keys.map(([metric,path]) => metric === name ? classify(path.split('/')) : undefined);
  $('measure').value = name;
  $('method').textContent = 'Widths show '+(name === 'cpu' ? 'process CPU time' : measures[name].name)+' by type of work.';
}

// Keep the place: the same types of work exist under every measure.
async function remeasure(name) {
  const steps = ancestry(current).slice(1).map(node => node.name);
  await choose(name);
  return open({...scope,steps});
}

async function start() {
  recording = await get('data/work/index.json.gz');
  const recorded = Object.keys(measures).filter(name => (recording.measures || ['cpu']).includes(name));
  if (!recorded.length) throw Error('This recording has no CPU samples.');
  $('measure').replaceChildren(...recorded.map(name => new Option(measures[name].label,name)));
  $('measure-label').hidden = recorded.length < 2;
  $('measure').onchange = () => remeasure($('measure').value).catch(failed);
  const query = new URLSearchParams(location.search), asked = query.get('measure');
  await choose(recorded.includes(asked) ? asked : recorded[0]);
  const files = report.projects.reduce((total,project) => total+project[3],0);
  const truncated = report.projects.reduce((total,project) => total+project[2],0);
  coverage = files.toLocaleString()+' files · recorded '+new Date(report.completed).toLocaleDateString();
  $('graph-note').textContent = 'Click a bar to descend from a type of work to projects, folders and files. Narrow bars are also listed below.';
  $('provenance').textContent = 'LeanPool '+report.commit+' · CPU time includes profiler overhead · '+truncated.toLocaleString()+' stacks were cut off and lack some callers.';
  $('project').replaceChildren(new Option('All projects',''),...report.projects.map(([name]) => new Option(name,name)));
  $('project').onchange = () => open({project:$('project').value});
  $('search').oninput = renderList;
  await open({project:query.get('project') || '',file:query.get('file') || '',steps:query.getAll('step')});
  new ResizeObserver(() => { if (current) drawFlame(); }).observe($('flame'));
}
start().catch(failed);
