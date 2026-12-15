'use strict';
const {allocateSourceTime} = require('./whole-pool-summary.cjs');

const labels = new Map(Object.entries({
  'Elab.async':'Async worker', 'Elab.command':'Command elaboration', 'Elab.lint':'Linting',
  'Elab.step':'Elaboration step', 'Elab.definition.header':'Declaration header',
  'Elab.definition.value':'Declaration value', 'Elab.attribute':'Attributes',
  'Source.tactic':'Tactic execution', 'Source.term':'Term elaboration',
  Compiler:'Compilation', Kernel:'Kernel type checking', addDecl:'Add declaration',
  'Meta.instantiateMVars':'Instantiate metavariables', 'Meta.isDefEq':'Definitional equality',
  'Meta.synthInstance':'Typeclass inference', 'Meta.whnf':'Weak head normalization'
}));
function wall(profile) {
  const elapsed = profile.elapsedMs;
  const imported = Math.min(elapsed, profile.clockCalibration.importElapsed * 1000);
  if (!(imported >= 0 && elapsed >= imported && Number.isFinite(elapsed))) throw Error('Invalid frontend clock');
  const paths = new Map(), totals = new Map([['Imports and header', imported]]);
  for (const node of profile.nodes) {
    const stack = paths.get(node.parentId) || ['Frontend'];
    const name = labels.get(node.category) || (/^(Elab|Meta|Kernel|Compiler)\.[A-Za-z0-9_.]{1,64}$/.test(node.category) ? node.category : 'Other traced scopes');
    paths.set(node.id, stack.includes(name) ? stack : [...stack,name]);
  }
  let remaining = elapsed - imported;
  for (const [node, ms] of allocateSourceTime(profile, imported)) {
    const key = paths.get(node.id).join('/');
    totals.set(key, (totals.get(key) || 0) + ms);
    remaining -= ms;
  }
  if (remaining < -0.001) throw Error('Overlapping wall assignments');
  totals.set('Frontend/Outside retained scopes', Math.max(0, remaining));
  return [...totals];
}
module.exports = {wall};
