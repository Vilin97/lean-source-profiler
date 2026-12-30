'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const readline = require('node:readline');
const { prepareBackend } = require('../out/capture.js');

// Only fixed labels leave the machine. Recognize the function itself, not
// names embedded in compiler-generated specialization suffixes.
const rules = [
  [/type_checker::infer_app/, 'Check application'],
  [/type_checker::infer_lambda/, 'Check lambda'],
  [/type_checker::infer_pi/, 'Check function type'],
  [/type_checker::unfold|unfoldDefinition|unfoldReducible|isDefEqDeltaStep_unfold/, 'Definition unfolding'],
  [/lazy_delta|isDefEq.*Delta|delta_step/, 'Delta reduction'],
  [/is_def_eq|isDefEq|ExprDefEq/, 'Definitional equality'],
  [/whnf|Whnf/, 'Weak head normalization'],
  [/reduceRec|reduce_recursor|reduceMatcher|iotaReduction/, 'Recursor reduction'],
  [/reduceProj|reduce_proj/, 'Projection reduction'],
  [/betaReduce|headBeta|apply_beta/, 'Beta reduction'],
  [/SynthInstance.*(tryInstance|tryCandidate|trySynth)/, 'Try instance'],
  [/SynthInstance.*(getInstances|resolveGlobal|resolveLocal)/, 'Find candidates'],
  [/SynthInstance.*(cache|Cache|TableKey)/, 'Instance cache'],
  [/SynthInstance.*(propagate|resume|processResult)/, 'Propagate solutions'],
  [/synthInstance|SynthInstance|trySynthInstance|synthesizeInstance/, 'Typeclass inference'],
  [/synthesizeSynthetic|syntheticMVars/, 'Synthetic metavariables'],
  [/instantiateMVars|instantiateLevelMVars/, 'Instantiate metavariables'],
  [/assignExprMVar|MVarId_assign|checkAssignment/, 'Assign metavariables'],
  [/inferType|infer_type|type_checker::infer/, 'Type inference'],
  [/check_level|isLevelDefEq|Level_isEquiv/, 'Universe checking'],
  [/type_checker::|lean_kernel_|lean::check_declaration|lean::environment::add|lean_add_decl/, 'Kernel type checking'],
  [/readModuleData|read_module|read_bin|compacted_region|olean_read/, 'Read module data'],
  [/finalizeImport/, 'Finalize imports'],
  [/importModules|import_modules|import_all|importModuleCore/, 'Load dependencies'],
  [/initializeExt|addImported|importEntries|importExtension/, 'Environment extensions'],
  [/Parser_|parseCommand|parseHeader/, 'Parsing'],
  [/expandMacro|macroExpansion/, 'Macro expansion'],
  [/Lean_(Compiler|IR|LCNF)_|compileDecl/, 'Compilation'],
  [/simpTheorem|Simp_|simpStep|simpGoal/, 'Simplification'],
  [/Lean_.*(Grind_|grind_)/, 'Grind'],
  [/Tactic_|evalTactic|runTactic/, 'Tactic execution'],
  [/Elab_Term_|elabTerm|elabApp/, 'Term elaboration'],
  [/elabCommand|Elab_Command_/, 'Command elaboration'],
  [/Lean_Elab_|elabDeclaration|elabDecl/, 'Elaboration'],
  [/Lean_Meta_/, 'Other metaprogramming'],
  [/Lean_Expr_|lean_expr_|lean::expr/, 'Expression operations'],
  [/Lean_Environment_|findConst|ConstantInfo/, 'Environment lookup'],
  [/Lean_PrettyPrinter|Lean_Message|ppExpr/, 'Diagnostics and rendering'],
  [/Lean_.*[Tt]race|SourceProfiler/, 'Instrumentation'],
  [/lean_alloc|lean_inc_|lean_dec_|lean_del_|lean_free_|lean::.*alloc/, 'Memory management'],
  [/lean_task_|lean::task/, 'Task runtime'],
  [/lean_nat_|lean::mpz|lean::nat/, 'Arithmetic'],
  [/HashMap|HashSet|RBMap|TreeMap|PersistentHash/, 'Map and set operations']
];
function category(symbol) {
  const name = symbol.split('___at___')[0].split('(')[0];
  const label = rules.find(([re]) => re.test(name))?.[1];
  if (!label) return undefined;
  if (name.includes('type_checker::') && label !== 'Kernel type checking') return 'Kernel type checking/' + label;
  if (name.includes('SynthInstance') && label !== 'Typeclass inference') return 'Typeclass inference/' + label;
  if (name.includes('isDefEq') && label !== 'Definitional equality') return 'Definitional equality/' + label;
  return label;
}

async function symbolTable(library) {
  const nm = spawn('nm', ['-n', '-S', '-C', '--defined-only', library], {stdio:['ignore','pipe','inherit']});
  const done = new Promise((resolve, reject) => { nm.once('error', reject); nm.once('close', resolve); });
  const starts = [], ends = [], labels = [];
  for await (const line of readline.createInterface({input:nm.stdout})) {
    const match = /^([a-f0-9]+) ([a-f0-9]+) [tT] (.+)$/.exec(line);
    if (!match) continue;
    const label = category(match[3]);
    if (!label) continue;
    const start = parseInt(match[1], 16);
    starts.push(start); ends.push(start + parseInt(match[2], 16)); labels.push(label);
  }
  if (await done !== 0 || !labels.includes('Typeclass inference') || !labels.includes('Kernel type checking'))
    throw new Error('Lean symbols missing or incompatible. Cannot collect a work profile.');
  return pc => {
    let lo = 0, hi = starts.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (starts[mid] <= pc) lo = mid + 1; else hi = mid; }
    return lo && pc < ends[lo-1] ? labels[lo-1] : undefined;
  };
}

// The deepest stack that lean/Work.c records on any processor.
const DEPTH = 2048;
const phases = ['Header and plugins', 'Imports', 'Frontend'];
// Repeated frames in a recursive call chain represent the same sample.
// Keep the first occurrence of each operation, preserving the caller order.
function stackKey(stack, phase) {
  const labels = new Set(stack.flatMap(name => name.split('/')));
  if (labels.size > 1) labels.delete('Task runtime');
  if (labels.size > 1 || phase === 'Imports') labels.delete('Elaboration');
  if (labels.size > 1) labels.delete('Other metaprogramming');
  return [...labels].join('/');
}

function decode(buffer, lookup) {
  const end = buffer.length - 32;
  if (end < 0 || end % 4) throw new Error('Invalid CPU recording');
  const cpu = Array.from({length:4}, (_,i) => buffer.readBigUInt64LE(end+8*i));
  const rows = phases.map((name,i) => ({name, cpuMs:Number(cpu[i+1]-cpu[i])/1e6, samples:0, truncated:0, stacks:new Map()}));
  if (rows.some(r => r.cpuMs < 0)) throw new Error('Invalid CPU clock');
  for (let pos = 0; pos < end;) {
    const header = buffer.readUInt32LE(pos), count = header >>> 8, row = rows[header & 3];
    if (!row || !count || count > DEPTH + 1 || pos + count * 4 > end) throw new Error('Invalid CPU sample');
    const stack = [];
    if (header & 4) row.truncated++;
    for (let i = 1; i < count; ++i) {
      const label = lookup(buffer.readUInt32LE(pos+4*i));
      if (label && label !== stack.at(-1)) stack.push(label);
    }
    const key = stackKey(stack, row.name);
    row.stacks.set(key, (row.stacks.get(key) || 0) + 1);
    row.samples++; pos += count*4;
  }
  return rows.map(r => ({...r, stacks:[...r.stacks]}));
}

/** A counting run: stacks taken once per fixed number of instructions, each with the
 *  heartbeats its thread spent since its last sample. Without a hardware counter the
 *  samples follow CPU time and `instructions` is zero. */
function decodeCounts(buffer, lookup) {
  const end = buffer.length - 64;
  if (end < 0 || end % 4) throw new Error('Invalid count recording');
  const clock = Array.from({length:8}, (_,i) => buffer.readBigUInt64LE(end+8*i));
  const rows = phases.map((name,i) => ({name, instructions:Number(clock[i+1]-clock[i]), cpuMs:Number(clock[i+5]-clock[i+4])/1e6,
    samples:0, truncated:0, stacks:new Map()}));
  if (rows.some(r => r.cpuMs < 0 || r.instructions < 0)) throw new Error('Invalid count clock');
  for (let pos = 0; pos < end;) {
    const header = buffer.readUInt32LE(pos), count = header >>> 8, row = rows[header & 3];
    if (!row || count < 2 || count > DEPTH + 2 || pos + count * 4 > end) throw new Error('Invalid count sample');
    const stack = [];
    if (header & 4) row.truncated++;
    for (let i = 1; i < count - 1; ++i) {
      const label = lookup(buffer.readUInt32LE(pos+4*i));
      if (label && label !== stack.at(-1)) stack.push(label);
    }
    const key = stackKey(stack, row.name), total = row.stacks.get(key) || [0,0];
    total[0]++; total[1] += buffer.readUInt32LE(pos+4*(count-1));
    row.stacks.set(key, total);
    row.samples++; pos += count*4;
  }
  return rows.map(r => ({...r, stacks:[...r.stacks].map(([key,[samples,heartbeats]]) => [key,samples,heartbeats])}));
}

async function sampler(repository, output, lake, signal) {
  const root = path.resolve(__dirname, '..');
  const backend = await prepareBackend(repository, lake, root, signal);
  const library = path.join(output, 'sampler.so');
  execFileSync('cc', ['-O2', '-shared', '-fPIC', path.join(root, 'lean/Work.c'), '-o', library, ...(process.arch === 'arm64' ? [] : ['-l:libunwind.so.8'])]);
  const lookup = await symbolTable(path.join(backend.prefix, 'lib/lean/libleanshared.so'));
  const file = entry => path.join(output, 'work', entry.id + '.bin');
  await fs.mkdir(path.join(output,'work'), {recursive:true});
  const countFile = entry => path.join(output, 'work', entry.id + '.count.bin');
  return { library, file, read: async entry => decode(await fs.readFile(file(entry)), lookup),
    countFile, readCounts: async entry => decodeCounts(await fs.readFile(countFile(entry)), lookup) };
}
module.exports = {stackKey, category, symbolTable, decode, decodeCounts, sampler};
