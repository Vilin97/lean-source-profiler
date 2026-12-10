#!/usr/bin/env node
// Compact source timers must leave Lean's internal tracing fast path and proof budgets intact.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { capture, prepareBackend, runProcess } = require('../out/capture.js');
const extensionRoot = path.resolve(__dirname, '..');
(async () => {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), 'lean-heartbeat-contract-'));
  try {
    await fs.writeFile(path.join(project, 'lean-toolchain'), 'leanprover/lean4:v4.34.0-rc2\n');
    await fs.writeFile(path.join(project, 'lakefile.toml'), 'name = "heartbeat-fixture"\n');
    const file = path.join(project, 'Heartbeat.lean'), output = path.join(project, 'capture.json');
    const source = `import Lean
open Lean Elab Tactic
class Chain (n : Nat) : Prop where
  holds : True
instance : Chain 0 := ⟨trivial⟩
instance [Chain n] : Chain (n + 1) := ⟨trivial⟩
elab "check_native_budget" : tactic => do
  let opts ← getOptions
  if opts.hasTrace then throwError "Internal tracing would charge the proof budget."
  unless opts.get "synthInstance.maxHeartbeats".toName (0 : Nat) == 100 do
    throwError "The native typeclass budget changed."
set_option synthInstance.maxHeartbeats 100
example : Chain 80 := by
  check_native_budget
  infer_instance
`;
    await fs.writeFile(file, source);
    const backend = await prepareBackend(project, 'lake', extensionRoot);
    const native = () => runProcess(backend.leanExecutable, [file], project,
      undefined, undefined, backend.env);
    await native();
    const profile = await capture({ file, extensionRoot, output });
    assert(profile.nodes.some(n => n.category === 'Source.tactic'), 'source timers remain active');
    const previous = await fs.readFile(output);
    await fs.writeFile(file, source.replace('maxHeartbeats 100', 'maxHeartbeats 1')
      .replace('  check_native_budget\n', ''));
    await assert.rejects(native(), /maximum number of heartbeats/);
    await assert.rejects(capture({ file, extensionRoot, output }), /maximum number of heartbeats/);
    assert.deepEqual(await fs.readFile(output), previous, 'failed capture cannot replace a valid one');
    // Tracing kept outside source scopes is charged to Lean's default budget, so capture lifts
    // that default. A budget the source sets explicitly stays in force.
    const budget = path.join(project, 'Budget.lean');
    await fs.writeFile(budget, `import Lean
open Lean Elab Tactic
elab "check_budget " n:num : tactic => do
  let actual := (← readThe Core.Context).maxHeartbeats
  unless actual == n.getNat * 1000 do throwError "The heartbeat budget is {actual}."
example : True := by
  check_budget 0
  trivial
set_option maxHeartbeats 400000 in
example : True := by
  check_budget 400000
  trivial
`);
    await assert.rejects(runProcess(backend.leanExecutable, [budget], project, undefined, undefined, backend.env),
      /The heartbeat budget is 200000000/);
    await capture({ file: budget, extensionRoot, output: path.join(project, 'budget.json') });
    // An instance search outside a source scope is charged for the retained tracing too, and
    // failed only under capture. Its default budget is raised, not lifted: a search that
    // reaches it fails with an error elaboration recovers from, and need not end without one.
    const typeclass = path.join(project, 'Typeclass.lean');
    await fs.writeFile(typeclass, `import Lean
open Lean Elab Tactic
elab "check_typeclass_budget " n:num : tactic => do
  let actual := Lean.Meta.synthInstance.maxHeartbeats.get (← getOptions)
  unless actual == n.getNat do throwError "The typeclass budget is {actual}."
example : True := by
  check_typeclass_budget 80000
  trivial
set_option synthInstance.maxHeartbeats 300 in
example : True := by
  check_typeclass_budget 300
  trivial
`);
    await assert.rejects(runProcess(backend.leanExecutable, [typeclass], project, undefined, undefined, backend.env),
      /The typeclass budget is 20000/);
    await capture({ file: typeclass, extensionRoot, output: path.join(project, 'typeclass.json') });
    // A search that reaches its budget fails with an ordinary error. Inside `first` the next
    // alternative recovers from it and the file builds, so the search must end under capture
    // as well: with the default lifted it ran until the machine was out of memory.
    const loop = `class Loop (n : Nat) : Prop where
  holds : True
instance [Loop (n + 1)] : Loop n := ⟨trivial⟩
`;
    const unrecovered = path.join(project, 'Unrecovered.lean'), recovered = path.join(project, 'Recovered.lean');
    await fs.writeFile(unrecovered, loop + 'example : True := (inferInstance : Loop 0).holds\n');
    await assert.rejects(runProcess(backend.leanExecutable, [unrecovered], project, undefined, undefined, backend.env),
      /maximum number of heartbeats \(20000\)/);
    await fs.writeFile(recovered, loop + `example : True := by
  first
    | exact (inferInstance : Loop 0).holds
    | trivial
`);
    await runProcess(backend.leanExecutable, [recovered], project, undefined, undefined, backend.env);
    await capture({ file: recovered, extensionRoot, output: path.join(project, 'recovered.json'), limits: { seconds: 120 } });
    console.log('PASS heartbeat: compact source timers preserve native internal-tracing fast path and explicit limits; the default budget is lifted, the default typeclass budget raised and still finite.');
  } finally { await fs.rm(project, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
