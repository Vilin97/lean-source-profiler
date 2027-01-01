'use strict';
// Rebuild the import artifacts of Lake's module setup from the sources' headers.
//
// LeanPool's CI empties `importArts` in the setup files it saves, because they
// were most of the build's size. A capture needs them: without them Lean looks
// up each import itself and also loads its private data, which Lake leaves out.
// The walk below is Lake's own (`fetchTransImportArts` in Lake/Build/Module.lean).
const fs = require('node:fs');
const path = require('node:path');

const WORD = /[^\s]+/y;

/** Skip whitespace, line comments and nested block comments. */
function skip(text, at) {
  for (;;) {
    while (at < text.length && /\s/.test(text[at])) at++;
    if (text.startsWith('--', at)) {
      const end = text.indexOf('\n', at);
      at = end < 0 ? text.length : end;
    } else if (text.startsWith('/-', at)) {
      let depth = 1;
      at += 2;
      while (depth) {
        const open = text.indexOf('/-', at), close = text.indexOf('-/', at);
        if (close < 0) return text.length;
        if (open >= 0 && open < close) { depth++; at = open + 2; }
        else { depth--; at = close + 2; }
      }
    } else return at;
  }
}

/** The module header: `module`, `prelude`, then imports with their modifiers. */
function parseHeader(text) {
  let at = 0;
  const peek = () => {
    at = skip(text, at);
    WORD.lastIndex = at;
    return WORD.exec(text)?.[0];
  };
  const take = word => {
    if (peek() !== word) return false;
    at += word.length;
    return true;
  };
  const isModule = take('module');
  take('prelude');
  const imports = [];
  for (;;) {
    const start = at;
    const isPublic = take('public'), isMeta = take('meta');
    if (!take('import')) { at = start; return { isModule, imports }; }
    const importAll = take('all'), name = peek();
    if (!name) throw new Error('Incomplete import');
    at += name.length;
    imports.push({ name: name.replace(/[«»]/g, ''), importAll, isMeta, isExported: isPublic || !isModule });
  }
}

/** Find modules in the repository and its Lake packages; Lean's own modules are not found. */
class Modules {
  constructor(repository) {
    this.repository = repository;
    // [sources, package]; the pool's own command library is kept with its CI scripts.
    this.roots = [[repository, repository], [path.join(repository, 'scripts/ci'), repository]];
    const packages = path.join(repository, '.lake/packages');
    for (const name of fs.existsSync(packages) ? fs.readdirSync(packages).sort() : []) {
      const directory = path.join(packages, name);
      this.roots.push([directory, directory]);
    }
    this.known = new Map();
  }
  get(name) {
    let found = this.known.get(name);
    if (found === undefined) {
      found = this.read(name);
      this.known.set(name, found);
    }
    return found;
  }
  read(name) {
    const file = name.split('.').join('/');
    const root = this.roots.find(([sources]) => fs.existsSync(path.join(sources, file + '.lean')));
    if (!root) return null;
    const header = parseHeader(fs.readFileSync(path.join(root[0], file + '.lean'), 'utf8'));
    const built = path.join(root[1], '.lake/build/lib/lean', file);
    const artifacts = header.isModule
      ? [[built + '.olean', built + '.olean.server'], [built + '.ir.sig', built + '.ir']] : [[built + '.olean'], []];
    const all = header.isModule ? [[...artifacts[0], built + '.olean.private'], artifacts[1]] : artifacts;
    return { name, ...header, artifacts, all, isDependency: root[1] !== this.repository };
  }
}

/** Modules of Lake packages that these modules need and nobody has compiled. */
function missingDependencies(modules, names) {
  const seen = new Set(names), queue = [...seen], missing = [];
  while (queue.length) {
    const module = modules.get(queue.pop());
    if (!module) continue;
    if (module.isDependency) {
      // Lake compiles a module after its imports, so those of a compiled one exist.
      if (!fs.existsSync(module.artifacts[0][0])) missing.push(module.name);
      continue;
    }
    for (const { name } of module.imports) if (!seen.has(name)) { seen.add(name); queue.push(name); }
  }
  return missing.sort();
}

/** Artifacts of every module that importing `name` makes visible, by module name. */
function importArtifacts(modules, name) {
  const target = modules.get(name);
  if (!target) throw new Error('No source for ' + name);
  const nonModule = !target.isModule, found = new Map(), allVisited = new Set(), metaVisited = new Set(), queue = [];
  for (const item of target.imports) {
    const module = modules.get(item.name);
    if (!module) continue;
    if (nonModule || item.importAll) found.set(item.name, module.all);
    else if (!found.has(item.name)) found.set(item.name, module.artifacts);
  }
  function enqueue(importAll, needsMeta, imports) {
    for (let index = imports.length - 1; index >= 0; index--) {
      const item = imports[index], module = modules.get(item.name);
      if (!module) continue;
      const reachable = importAll || item.isExported;
      const all = nonModule || importAll && item.importAll, meta = needsMeta || reachable && item.isMeta;
      if (reachable || meta) queue.push([module, all, meta]);
    }
  }
  for (let index = target.imports.length - 1; index >= 0; index--) {
    const item = target.imports[index], module = modules.get(item.name);
    if (module) enqueue(nonModule || item.importAll, item.isMeta, module.imports);
  }
  while (queue.length) {
    const [module, importAll, needsMeta] = queue.pop(), existing = found.get(module.name);
    const doAll = importAll && !allVisited.has(module.name), doMeta = needsMeta && !metaVisited.has(module.name);
    if (existing && !(existing[0].length > 1 && (doAll || doMeta))) continue;
    if (importAll) allVisited.add(module.name);
    if (needsMeta) metaVisited.add(module.name);
    found.set(module.name, allVisited.has(module.name) || existing?.[0].length > 2 ? module.all : module.artifacts);
    enqueue(importAll, needsMeta, module.imports);
  }
  return Object.fromEntries(found);
}

/** Return the setup with complete import artifacts. */
function completeSetup(modules, setup) {
  return { ...setup, importArts: importArtifacts(modules, setup.name) };
}

module.exports = { parseHeader, Modules, missingDependencies, importArtifacts, completeSetup };
