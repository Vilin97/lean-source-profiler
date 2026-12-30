#!/usr/bin/env node
// Counting runs must repeat exactly, cover every command once and cost what the plain compiler costs.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { count, prepareBackend, runProcess } = require('../out/capture.js');
const extensionRoot = path.resolve(__dirname, '..');
(async () => {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), 'lean-count-contract-'));
  try {
    await fs.writeFile(path.join(project, 'lean-toolchain'), 'leanprover/lean4:v4.36.0\n');
    await fs.writeFile(path.join(project, 'lakefile.toml'), 'name = "count-fixture"\n');
    const file = path.join(project, 'Count.lean'), theorems = 3000;
    await fs.writeFile(file, ['import Lean', 'theorem heavy : ∀ x : Fin 60, ∀ y : Fin 12, x.val + y.val = y.val + x.val := by decide',
      ...Array.from({ length: theorems }, (_, i) => `theorem small${i} : ${i} + 1 = ${i + 1} := rfl`), 'mutual', 'def a : Nat := 1', 'def b : Nat := 2', 'end'].join('\n') + '\n');
    const totals = run => ['commands', 'linters'].map(kind => run[kind].reduce((sum, row) => sum + row[2], 0));
    const first = await count({ file, extensionRoot }), second = await count({ file, extensionRoot });
    assert.deepEqual(totals(first), totals(second), 'heartbeats repeat');
    assert.equal(first.commands.filter(row => row[0]).length, theorems + 3, 'one record per theorem, one for the mutual block and one for the end of the file');
    assert.ok(first.commands[0][2] > 10 * first.commands[1][2], 'costs belong to their commands');
    const backend = await prepareBackend(project, 'lake', extensionRoot), began = performance.now();
    await runProcess(backend.leanExecutable, ['-DElab.async=false', file], project, undefined, undefined, backend.env);
    const plain = performance.now() - began, counted = Math.min(first.elapsedMs, second.elapsedMs);
    // Recording once copied all earlier costs for every command, which took far longer than the file.
    assert.ok(counted < 2 * plain, `counting took ${counted} ms and the plain compiler ${plain} ms`);
    console.log(JSON.stringify({ result: 'PASS', heartbeats: totals(first), countedMs: Math.round(counted), plainMs: Math.round(plain) }));
  } finally { await fs.rm(project, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
