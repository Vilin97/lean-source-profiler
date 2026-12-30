const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { runProcess, findProjectRoot, readProfile, stopLargest, ProcessLimitError } = require('../out/capture.js');

test('process arguments are literal, with no shell interpretation', async () => {
  const value = 'spaces $(echo should-not-run) `touch fake`';
  const text = await runProcess(process.execPath,['-e','process.stdout.write(process.argv[1])',value],process.cwd());
  assert.equal(text,value);
});
test('nonzero exit is surfaced with diagnostic text', async () => {
  await assert.rejects(runProcess(process.execPath,['-e','console.error("proof failed");process.exit(7)'],process.cwd()),/exit 7.*proof failed/s);
});
test('capture cancellation terminates the process', async () => {
  const controller = new AbortController();
  const promise = runProcess(process.execPath,['-e','setInterval(()=>{},1000)'],process.cwd(),controller.signal);
  setTimeout(()=>controller.abort(),100);
  await assert.rejects(promise,/cancelled/);
});
test('pre-cancelled process is never started', async () => {
  const controller = new AbortController();controller.abort();
  await assert.rejects(runProcess('/does-not-exist',[],process.cwd(),controller.signal),/cancelled/);
});
const bounded = (script, limits) => runProcess(process.execPath,['-e',script],process.cwd(),undefined,undefined,undefined,false,limits);
test('a process over its time limit is stopped and says so', async () => {
  const started = Date.now();
  await assert.rejects(bounded('setInterval(()=>{},1000)',{seconds:0.2}),
    error => error instanceof ProcessLimitError && error.limit === 'time' && /Stopped after 0.2 seconds/.test(error.message));
  assert.ok(Date.now() - started < 5000);
});
test('a process over its memory limit is stopped and says so', { skip: process.platform !== 'linux' }, async () => {
  await assert.rejects(bounded('const held=Buffer.alloc(400*2**20,1);setInterval(()=>held[0],1000)',{memoryBytes:150*2**20}),
    error => error instanceof ProcessLimitError && error.limit === 'memory' && /over the limit of 0.1 GiB/.test(error.message));
});
test('when the machine runs short, the process that holds the most is stopped', { skip: process.platform !== 'linux' }, async () => {
  assert.equal(await stopLargest('nothing runs'), undefined);
  const hold = (mebibytes, ms) => bounded(`const held=Buffer.alloc(${mebibytes}*2**20,1);setTimeout(()=>process.stdout.write(String(held.length)),${ms})`, {seconds:60});
  const small = hold(20, 2500), large = hold(300, 60_000);
  const stopped = assert.rejects(large, error => error.limit === 'memory' && /the machine is short/.test(error.message));
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.ok((await stopLargest('the machine is short')).bytes > 300 * 2 ** 20);
  await stopped;
  assert.equal(await small, String(20 * 2 ** 20), 'the other one finishes');
});
test('a process that ignores a request to stop is stopped at its limit all the same', async () => {
  await assert.rejects(bounded('process.on("SIGTERM",()=>{});setInterval(()=>{},1000)',{seconds:0.3}),/over the time limit/);
});
test('a process within its limits finishes as usual and leaves no timer behind', async () => {
  assert.equal(await bounded('process.stdout.write("ok")',{seconds:3600,memoryBytes:2**40}),'ok');
  await assert.rejects(bounded('console.error("proof failed");process.exit(7)',{seconds:3600,memoryBytes:2**40}),/exit 7.*proof failed/s);
});
test('nearest nested Lake project wins over parent toolchain', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'lean-project-test-'));
  try {
    await fs.writeFile(path.join(root,'lean-toolchain'),'leanprover/lean4:v4.34.0-rc2');
    const nested=path.join(root,'nested'); await fs.mkdir(path.join(nested,'Lean'),{recursive:true});
    await fs.writeFile(path.join(nested,'lakefile.toml'),'name="test"');
    assert.equal(await findProjectRoot(path.join(nested,'Lean','File.lean')),nested);
  } finally { await fs.rm(root,{recursive:true,force:true}); }
});
test('malformed JSON error is readable', async () => {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'lean-profile-test-'));
  try { const file=path.join(root,'bad.json'); await fs.writeFile(file,'{'); await assert.rejects(readProfile(file),/Could not read profile JSON/); }
  finally { await fs.rm(root,{recursive:true,force:true}); }
});
