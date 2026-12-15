'use strict';

const $ = id => document.getElementById(id);
const time = ms => ms >= 3600000 ? (ms/3600000).toFixed(2)+' h'
  : ms >= 60000 ? (ms/60000).toFixed(2)+' min' : ms >= 1000 ? (ms/1000).toFixed(2)+' s' : ms.toFixed(2)+' ms';
const percent = (part,total) => (total ? part/total*100 : 0).toFixed(1)+'%';
const sorted = map => [...map.values()].sort((a,b) => b.ms-a.ms);
let report, source, files, trail = [], revision = 0;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

async function get(path) {
  const response = await fetch(path, {cache:'no-store'});
  if (!response.ok) throw Error('Cannot read the work recording. Reload after the publication finishes.');
  return new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).json();
}

function row(label, value, total, detail, action) {
  const node = element(action ? 'button':'div', undefined, 'work-row');
  if (action) node.onclick = action;
  const track = element('span', undefined, 'track');
  const bar = element('i');
  bar.style.width = (100*value/total)+'%';
  track.append(bar);
  node.append(element('span', label+(action?' ›':'')), element('span', time(value)+' · '+percent(value,total)), track);
  if (detail) node.append(element('small',detail));
  return node;
}

function scope(name) {
  return {name, ms:0, self:0, count:0, children:new Map(), owners:new Map()};
}

function add(map, name, ms, count) {
  if (!map.has(name)) map.set(name,scope(name));
  const entry = map.get(name);
  entry.ms += ms;
  entry.count += count;
  return entry;
}

// Rows are terminal assignments. Charge each path to its ancestors once.
// Only allocate the visible level. A full recording can have millions
// of (owner, path) pairs, while each level has only dozens of categories.
function tree(keys, groups, metric, focus, trail) {
  const root = scope(focus || 'All work');
  const current = trail.length ? scope(trail.at(-1)) : root;
  const ranking = new Map();
  for (const [owner,rows] of groups) {
    for (const [key,ms,n] of rows) {
      const [kind,names] = keys[key];
      if (kind !== metric) continue;
      for (const label of names) add(ranking,label,ms,n);
      const start = focus ? names.indexOf(focus)+1 : 0;
      if (focus && !start) continue;
      root.ms += ms;
      root.count += n;
      if (!trail.every((name,i)=>names[start+i]===name)) continue;
      if (current !== root) {
        current.ms += ms;
        current.count += n;
      }
      add(current.owners, owner, ms, n);
      const index = start + trail.length;
      if (index === names.length) current.self += ms;
      else {
        const child = add(current.children, names[index], ms, n);
        if (index+1 === names.length) child.self += ms;
      }
    }
  }
  return {root,current,ranking};
}

function drill(index) {
  trail = trail.slice(0,index);
  render();
}

function chooseProject(i) {
  $('project').value = i;
  loadFiles().catch(failed);
}

function saveSelection(cpu,project,file,focus) {
  const url = new URL(location.href);
  url.search = '?view=work';
  if (cpu) url.searchParams.set('metric','cpu');
  if (project>=0) url.searchParams.set('project',report.projects[project][0]);
  if (project>=0 && file>=0) url.searchParams.set('file',files[file][0]);
  if (focus) url.searchParams.set('focus',focus);
  for (const name of trail) url.searchParams.append('step',name);
  history.replaceState(null,'',url);
  $('work').href=url;
}

function render() {
  const cpu = $('work-metric').value !== 'wall';
  const project = Number($('project').value);
  const file = Number($('file').value);
  const groups = project < 0 ? report.projects : file < 0 ? files : [files[file]];
  const count = project < 0 ? groups.reduce((n,r)=>n+r[3],0) : groups.length;
  const kind = cpu?'cpu':'wall';
  const {root,current,ranking} = tree(report.keys,groups,kind,$('focus').value,trail);
  if (trail.length && !current.ms) return drill(trail.length-1);
  const focus = $('focus'), selected = focus.value;
  focus.replaceChildren(new Option('All work',''));
  for (const entry of sorted(ranking)) focus.add(new Option(entry.name+' · '+time(entry.ms),entry.name));
  if (selected && !ranking.has(selected)) focus.add(new Option(selected+' · no samples',selected));
  focus.value = selected;
  saveSelection(cpu,project,file,selected);
  const link=$('source');
  link.href='./';
  if (project>=0 && !source.includes('preview')) {
    link.href=file>=0 ? './?path='+encodeURIComponent(files[file][0])
      : './?project='+encodeURIComponent(report.projects[project][0]);
  }
  $('progress').textContent = (source.includes('preview') ? 'CPU preview · selected files only · ' : '')+
    count.toLocaleString()+(count===1?' file · ':' files · ')+report.commit.slice(0,12)+' · '+report.completed.slice(0,10);
  $('work-method').textContent = cpu
    ? 'Measured process CPU by phase, then estimates from sampled Lean stacks. '+groups.reduce((n,r)=>n+r[2],0).toLocaleString()+' truncated stacks in the selected files.'
    : 'Elapsed time across files. Imports include reading the header. The frontend is partitioned by the deepest retained operation on each active thread.';
  const crumbs = $('trail');
  crumbs.replaceChildren();
  for (const [i,name] of [root.name,...trail].entries()) {
    if (i) crumbs.append('›');
    const link=element('button',name);
    link.onclick = () => drill(i);
    crumbs.append(link);
  }
  $('total').textContent = time(current.ms)+' · '+percent(current.ms,root.ms)+' of '+root.name.toLowerCase()+
    (cpu?' · '+current.count.toLocaleString()+' samples':'');
  const rows = $('rows');
  rows.replaceChildren();
  if (!current.ms) rows.append('No measured time in this selection.');
  for (const node of sorted(current.children)) {
    const detail = 'Self '+time(node.self)+(cpu?' · '+node.count.toLocaleString()+' samples':'');
    rows.append(row(node.name,node.ms,current.ms,detail,()=>{trail.push(node.name);render();}));
  }
  if (current.self) rows.append(row('Self',current.self,current.ms,'No finer category recorded'));
  const hot = $('hot');
  hot.replaceChildren();
  $('hot-title').textContent = project < 0 ? 'Projects in this scope' : 'Files in this scope';
  const indexes = new Map(groups.map(([name],i)=>[name,i]));
  const owners = sorted(current.owners);
  let index=0;
  function more() {
    const end = Math.min(owners.length,index+40);
    for (;index<end;index++) {
      const node=owners[index], i=indexes.get(node.name);
      const click = project < 0 ? ()=>chooseProject(i) : file < 0 ? ()=>{$('file').value=i;render();} : undefined;
      hot.append(row(node.name,node.ms,current.ms,cpu?node.count+' samples':'',click));
    }
    if (index<owners.length) {
      const button=element('button','Show more');
      button.onclick=()=>{button.remove();more();};
      hot.append(button);
    }
  }
  more();
}

async function loadFiles(requested) {
  const token=++revision, i=Number($('project').value);
  $('file').disabled=true;
  $('focus').disabled=true;
  $('rows').replaceChildren();
  $('hot').replaceChildren();
  $('trail').replaceChildren();
  $('total').textContent='Loading…';
  $('file').replaceChildren(new Option('All files','-1'));
  if (i>=0) {
    const [commit, data]=await get(source+i+'.json.gz');
    if (token!==revision) return;
    if (commit!==report.commit) throw Error('Snapshot changed. Please reload.');
    files=data;
    files.forEach(([name],i)=>$('file').add(new Option(name,i)));
    if (requested) $('file').value=files.findIndex(([name])=>name===requested);
    $('file').disabled=false;
  }
  $('focus').disabled=false;
  render();
}

async function change(initial,selection) {
  const token=++revision;
  $('work-view').hidden=true;
  const preview=$('work-metric').value==='preview';
  const path=preview?'data/work/preview/':'data/work/';
  const data=initial || await get(path+'index.json.gz');
  if (token!==revision) return;
  for (const key of data.keys) key[1]=key[1].split('/');
  source=path; report=data; trail=[];
  $('project').replaceChildren(new Option('All projects','-1'));
  report.projects.forEach(([name],i)=>$('project').add(new Option(name,i)));
  $('focus').replaceChildren(new Option('All work',''));
  if (selection) {
    const focus=selection.get('focus');
    if (focus && data.keys.some(([,labels])=>labels.includes(focus))) {
      $('focus').add(new Option(focus,focus,true,true));
    }
    $('project').value=report.projects.findIndex(([name])=>name===selection.get('project'));
    trail=selection.getAll('step').slice(0,64);
  }
  await loadFiles(selection?.get('file'));
  $('work-view').hidden=false;
}

function failed(error) { $('progress').textContent=error.message; }
async function start() {
  const data=await get('data/work/index.json.gz');
  $('work-metric').add(new Option('Elapsed time','wall'));
  if (data.keys.some(([kind])=>kind==='cpu')) $('work-metric').add(new Option('Process CPU','cpu'));
  else if (data.preview) $('work-metric').add(new Option('CPU preview · subset','preview'));
  $('work-metric').onchange=()=>{
    const current=new URLSearchParams(location.search);
    if (source.includes('preview') || $('work-metric').value==='preview') {
      current.delete('project');
      current.delete('file');
    }
    change(null,current).catch(failed);
  };
  $('project').onchange=()=>{trail=[];loadFiles().catch(failed);};
  $('file').onchange=render;
  $('focus').onchange=()=>drill(0);
  const selection=new URLSearchParams(location.search);
  if (selection.get('metric')==='cpu' && $('work-metric').options.length>1) $('work-metric').selectedIndex=1;
  await change($('work-metric').value==='preview'?null:data,selection);
}
start().catch(failed);
