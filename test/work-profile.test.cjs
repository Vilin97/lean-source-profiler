const test = require('node:test');
const assert = require('node:assert/strict');
const {decode, category, stackKey} = require('../scripts/work-profile.cjs');
const {wall} = require('../scripts/work-wall.cjs');

test('nested Lean work and kernel calls have distinct labels', () => {
  assert.equal(category('l_Lean_Meta_synthInstance'), 'Typeclass inference');
  assert.equal(category('l___private_Lean_Meta_ExprDefEq_0__Lean_Meta_isDefEqDeltaStep_unfoldBoth'), 'Definitional equality/Definition unfolding');
  assert.equal(category('lean::type_checker::whnf(lean::expr const&)'), 'Kernel type checking/Weak head normalization');
  assert.equal(category('l_Array_map___at___Lean_Meta_isDefEq'), undefined);
  assert.equal(stackKey(['Task runtime','Typeclass inference','Definitional equality','Typeclass inference'],'Frontend'),
    'Typeclass inference/Definitional equality');
});

test('CPU phase clocks, missing frames, truncation and malformed records', () => {
  const data = Buffer.alloc(48);
  [0x102,0x306,10,20].forEach((value,i)=>data.writeUInt32LE(value,4*i));
  [1n,1n,2000001n,22000001n].forEach((value,i)=>data.writeBigUInt64LE(value,16+8*i));
  const [,imports,frontend] = decode(data, pc=>pc===10?'Term elaboration':'Type inference');
  assert.deepEqual([imports.samples,imports.cpuMs,frontend.samples,frontend.cpuMs,frontend.truncated],[0,2,2,20,1]);
  assert.deepEqual(frontend.stacks,[['',1],['Term elaboration/Type inference',1]]);
  data.writeUInt32LE(0xffff,0);
  assert.throws(()=>decode(data,()=>''),/Invalid CPU sample/);
});

test('wall tree clips imports, divides simultaneous threads and leaves gaps visible', () => {
  const profile = {elapsedMs:12,clockCalibration:{importElapsed:0.002},nodes:[
    {id:0,startMs:0,durationMs:10,thread:'a',category:'Elab.command'},
    {id:1,parentId:0,startMs:3,durationMs:6,thread:'a',category:'Source.term'},
    {id:2,startMs:5,durationMs:4,thread:'b',category:'Kernel'}
  ]};
  const rows = new Map(wall(profile));
  assert.equal(rows.get('Imports and header'),2);
  assert.equal(rows.get('Frontend/Command elaboration/Term elaboration'),4);
  assert.equal(rows.get('Frontend/Kernel type checking'),2);
  assert.equal(rows.get('Frontend/Outside retained scopes'),2);
  assert.equal([...rows.values()].reduce((a,b)=>a+b),12);
});
