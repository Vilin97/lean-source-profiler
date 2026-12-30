#!/usr/bin/env node
'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const { capture, count, readProfile, ProcessLimitError } = require('../out/capture.js');
const { discoverLeanFiles } = require('../out/collection.js');
const { wall } = require('./work-wall.cjs');
const { sampler } = require('./work-profile.cjs');
const { countTotals, summarize } = require('./whole-pool-summary.cjs');

const extensionRoot = path.resolve(__dirname, '..');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const fileDigest = async file => digest(await fs.readFile(file));
const now = () => new Date().toISOString();

// What the public recording says about a file that was left out. Fixed texts: the
// diagnostics hold local paths and stay in the recording's errors.json.
const REASONS = { time: 'Capture stopped at the time limit.', memory: 'Capture stopped at the memory limit.', error: 'Capture failed.' };
// And about a file that has times but no counts. Some proofs only compile with Lean's
// parallel elaboration, while costs can only be told apart on one thread.
const UNCOUNTED = { time: 'Counting stopped at the time limit.', memory: 'Counting stopped at the memory limit.', error: 'Its single-threaded compilation failed.' };

function setting(name, fallback, whole = false) {
  const text = process.env[name];
  if (text === undefined || text === '') return fallback;
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0 || (whole ? !Number.isInteger(value) : value === 0)) throw new Error(`Invalid ${name}: ${text}`);
  return value;
}

// One file may not hold the machine: on 2026-12-10 a single capture ran for 6 hours 45
// minutes and held 80 GB. The slowest of the 47,897 captures published on 2026-12-01 took
// 70 seconds. A publication leaves out the few files that cannot be captured within these
// bounds, or at all, and names them; more than a few means the fault is not in the files.
function bounds() {
  return { fileSeconds: setting('LEAN_POOL_PROFILE_FILE_SECONDS', 1800),
    fileMemoryBytes: Math.round(setting('LEAN_POOL_PROFILE_FILE_MEMORY_GIB', 16) * 2 ** 30),
    maxFailedFiles: setting('LEAN_POOL_PROFILE_MAX_FAILED_FILES', 10, true),
    maxUncountedFiles: setting('LEAN_POOL_PROFILE_MAX_UNCOUNTED_FILES', 100, true) };
}

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = file + '.' + process.pid + '.tmp';
  await fs.writeFile(temporary, JSON.stringify(value, null, 2) + '\n');
  await fs.rename(temporary, file);
}

async function run(command, args, cwd, signal, inherit = true) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, signal, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', tail = '';
    function log(chunk) {
      tail = (tail + chunk).slice(-4096);
      if (inherit) process.stderr.write(chunk);
    }
    child.stdout.on('data', chunk => { if (inherit) log(chunk); else output += chunk; });
    child.stderr.on('data', log);
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(output.trim()) : reject(new Error(`${command} exited ${code}: ${tail}`)));
  });
}

function groupName(sourcePath) { return sourcePath.split('/')[1].replace(/\.lean$/, ''); }
function setupPath(repository, entry) { return path.join(repository, '.lake/build/ir', entry.path.replace(/\.lean$/, '.setup.json')); }
function rawPath(output, entry) { return path.join(output, 'raw', entry.id.padStart(6, '0') + '.leanprofile.json'); }
function summaryPath(output, entry) { return path.join(output, 'full/summaries', entry.id + '.json'); }
function receiptPath(output, entry) { return path.join(output, 'receipts', entry.id + '.json'); }

async function inventory(repository, signal) {
  const scope = await discoverLeanFiles(path.join(repository, 'LeanPool'));
  const excluded = (process.env.LEAN_POOL_PROFILE_EXCLUDE || '').split(',').filter(Boolean);
  const projects = new Map();
  let count = 0;
  for (const file of scope.files) {
    const relative = path.relative(repository, file).split(path.sep).join('/'), name = groupName(relative);
    if (excluded.includes(name)) continue;
    const source = await fs.readFile(file);
    const entry = { id: String(count++), path: relative, sha256: digest(source), lines: source.toString('utf8').split(/\r?\n/).length };
    if (!projects.has(name)) projects.set(name, { name, files: [], lines: 0 });
    const project = projects.get(name);
    project.files.push(entry); project.lines += entry.lines;
  }
  if (!count) throw new Error('The source inventory is empty.');
  const commit = await run('git', ['rev-parse', 'HEAD'], repository, signal, false);
  const profilerCommit = await run('git', ['rev-parse', 'HEAD'], extensionRoot, signal, false);
  const configuration = {};
  for (const file of ['lean-toolchain', 'lakefile.toml', 'lake-manifest.json']) {
    try { configuration[file] = await fileDigest(path.join(repository, file)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return { repository, commit, profilerCommit, files: count, projects: [...projects.values()], configuration,
    configurationMode: 'native-lake', captureMode: 'compact',
    ...(process.env.LEAN_POOL_PROFILE_WORK === '1' ? {workMode:'linux-cpu-v1'} : {}),
    ...(process.env.LEAN_POOL_PROFILE_COUNTS === '1' ? {countMode:'plain-single-thread-v1'} : {}), excluded: [...scope.excluded, ...excluded] };
}

async function initialize(repository, output, signal) {
  await run('git', ['diff', '--exit-code', 'HEAD'], repository, signal, false);
  const current = await inventory(repository, signal), file = path.join(output, 'inventory.json');
  try {
    if (!isDeepStrictEqual(await readJson(file), current)) throw new Error('Cannot resume: pinned source inventory, configuration or profiler changed.');
  } catch (error) { if (error.code !== 'ENOENT') throw error; await writeJson(file, current); }
  const metadata = path.join(output, 'run.json');
  try { await readJson(metadata); }
  catch (error) { if (error.code !== 'ENOENT') throw error; await writeJson(metadata, { startedAt: now() }); }
  return current;
}

async function nativeSetupDigest(repository, entry, lake, signal) {
  const setup = setupPath(repository, entry);
  try {
    return await fileDigest(setup);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  // Lake can reuse the olean even when the setup file written during compilation is gone.
  const configuration = await run(lake, ['setup-file', entry.path], repository, signal, false);
  await writeJson(setup, JSON.parse(configuration));
  return fileDigest(setup);
}

async function buildProject(repository, output, project, lake, signal) {
  const marker = path.join(output, 'builds', project.name + '.json');
  // Only Lake can validate the transitive artifact graph. A saved source setup and
  // root olean can remain unchanged after an imported artifact has disappeared.
  for (let index = 0; index < project.files.length; index += 128) {
    const targets = project.files.slice(index, index + 128).map(entry => '+' + entry.path.replace(/\.lean$/, '').replaceAll('/', '.') + ':olean');
    await run(lake, ['build', ...targets], repository, signal);
  }
  const built = {};
  for (const entry of project.files) built[entry.path] = await nativeSetupDigest(repository, entry, lake, signal);
  await writeJson(marker, built);
}

async function completed(repository, output, entry, work) {
  try {
    const receipt = await readJson(receiptPath(output, entry));
    return (!work || receipt.workSha256 === await fileDigest(work.file(entry))) &&
      receipt.sourceSha256 === entry.sha256 && receipt.setupSha256 === await fileDigest(setupPath(repository, entry)) &&
      receipt.rawSha256 === await fileDigest(rawPath(output, entry)) && receipt.summarySha256 === await fileDigest(summaryPath(output, entry));
  } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

// Compile the file again without tracing and count its instructions and heartbeats.
async function countFile(source, entry, lake, signal, limits, work) {
  const output = work.countFile(entry);
  await fs.rm(output, {force:true});
  const { commands, linters } = await count({ file: source, extensionRoot, lakePath: lake, signal, limits, workSampler: {library:work.library, output} });
  const phases = await work.readCounts(entry);
  return { commands, linters, phases };
}

// The work a summary carries for the exporter's report of types of work.
async function workOf(profile, entry, work, counts) {
  return { wall:wall(profile), cpu:await work.read(entry), ...(counts && {counts:{phases:counts.phases, heartbeats:countTotals(counts).heartbeats}}) };
}

/** Record one file. With `counting` set to 'optional', a file that cannot be counted keeps
 *  its times, and the reason is returned. */
async function captureFile(repository, output, entry, lake, signal, limits, captureProfile = capture, work, counting = false) {
  if (await completed(repository, output, entry, work)) return;
  if (work) await fs.rm(work.file(entry), {force:true});
  const source = path.join(repository, entry.path), setup = setupPath(repository, entry);
  const setupBefore = await fileDigest(setup);
  if (await fileDigest(source) !== entry.sha256) throw new Error('Source changed before capture.');
  const profile = await captureProfile({ file: source, extensionRoot, output: rawPath(output, entry), mode: 'compact', thresholdMs: 1, lakePath: lake, signal, limits,
    workSampler: work && {library:work.library, output:work.file(entry)} });
  if (profile.moduleSetup?.mode !== 'lake' || setupBefore !== await fileDigest(setup)) throw new Error('Capture did not retain its native module setup.');
  if (digest(profile.sourceText) !== entry.sha256) throw new Error('Captured source does not match the inventory.');
  let counts, uncounted;
  if (counting) {
    try { counts = await countFile(source, entry, lake, signal, limits, work); }
    catch (error) {
      if (counting !== 'optional' || signal.aborted) throw error;
      uncounted = error;
    }
  }
  if (counts && (setupBefore !== await fileDigest(setup) || await fileDigest(source) !== entry.sha256)) throw new Error('Source or setup changed before its cost was counted.');
  const summary = summarize(profile, entry, counts);
  if (uncounted) summary.uncounted = UNCOUNTED[uncounted instanceof ProcessLimitError ? uncounted.limit : 'error'];
  if (work) summary.work = await workOf(profile, entry, work, counts);
  await writeJson(summaryPath(output, entry), summary);
  await writeJson(receiptPath(output, entry), {
    ...(work && {workSha256:await fileDigest(work.file(entry))}),
    sourceSha256: entry.sha256, setupSha256: setupBefore,
    rawSha256: await fileDigest(rawPath(output, entry)), summarySha256: await fileDigest(summaryPath(output, entry)) });
  return uncounted?.message;
}

async function audit(repository, output, expected, signal, failures = new Map(), work) {
  if (expected.workMode && !work) work = await sampler(repository, output, process.env.LAKE || 'lake', signal);
  const actual = await inventory(repository, signal);
  if (!isDeepStrictEqual(actual, expected)) throw new Error('Final source inventory differs from the pinned inventory.');
  const files = {}, entries = [], versions = new Set();
  for (const project of expected.projects) {
    const builds = await readJson(path.join(output, 'builds', project.name + '.json'));
    for (const entry of project.files) {
      if (signal.aborted) throw new Error('Audit cancelled.');
      if (failures.has(entry.path)) { entries.push({ id: entry.id, path: entry.path, status: 'error', error: failures.get(entry.path) }); continue; }
      if (builds[entry.path] !== await fileDigest(setupPath(repository, entry)) || !await completed(repository, output, entry, work)) throw new Error(`Missing or changed native build/capture: ${entry.path}`);
      const profile = await readProfile(rawPath(output, entry));
      const summary = await readJson(summaryPath(output, entry));
      const rebuilt = summarize(profile, entry);
      if (work) rebuilt.work = {wall:wall(profile), cpu:await work.read(entry)};
      if (profile.sourceFile !== path.join(repository, entry.path) || digest(profile.sourceText) !== entry.sha256 ||
        !isDeepStrictEqual(summary, JSON.parse(JSON.stringify(rebuilt)))) throw new Error(`Recording/summary audit failed: ${entry.path}`);
      const { source, children, work: samples, ...metadata } = summary;
      files[entry.path] = metadata; entries.push({ id: entry.id, path: entry.path, status: 'ok' }); versions.add(profile.leanVersion);
    }
    console.log(`Audited ${project.name}: ${project.files.length} files`);
  }
  return { files, entries, versions: [...versions] };
}

async function finish(repository, output, expected, signal, errors = [], limits = bounds(), work) {
  const failures = new Map(errors.map(error => [error.path, REASONS[error.reason] ?? REASONS.error]));
  await conclude(output, expected, await audit(repository, output, expected, signal, failures, work), limits);
}

/** Write the overview and the coverage of a recording whose files have all been checked. */
async function conclude(output, expected, checked, limits) {
  const completedAt = now();
  const failed = checked.entries.filter(entry => entry.status === 'error').map(({ path, error }) => ({ path, error }));
  const uncounted = Object.values(checked.files).filter(file => file.uncounted).map(file => ({ path: file.path, reason: file.uncounted }));
  const { startedAt } = await readJson(path.join(output, 'run.json'));
  const session = { schemaVersion: 2, kind: 'lean-source-profile-session', startedAt, completedAt, status: 'complete',
    wallMs: Date.parse(completedAt) - Date.parse(startedAt), plannedFileCount: expected.files, files: checked.entries,
    leanVersions: checked.versions, configurationMode: expected.configurationMode, excluded: expected.excluded };
  await writeJson(path.join(output, 'full/overview.json'), { name: 'LeanPool', commit: expected.commit, profilerCommit: expected.profilerCommit,
    inventory: expected.projects.map(project => ({ name: project.name, files: project.files.length, lines: project.lines })), session, files: checked.files });
  await writeJson(path.join(output, 'final-coverage.json'), { checkedAt: completedAt, result: 'PASS', expected: expected.files,
    filesystemFiles: expected.files, successful: checked.entries.length - failed.length, failed: failed.length, failedFiles: failed, uncountedFiles: uncounted, limits,
    missing: [], unexpected: [],
    allSourcesUnchanged: true, allSummariesMatchRecordings: true, allProjectBuildsPassed: true, projectGroups: expected.projects.length,
    sessionCompletedAt: completedAt, commit: expected.commit });
}

// The capture failures of the pass before this one. A file is left out of a publication
// only when it has failed in two passes: the first failure may be a missing import or a
// stopped machine, which the caller repairs before it runs the next pass.
async function earlierFailures(output) {
  try { return new Set((await readJson(path.join(output, 'errors.json'))).filter(error => error.stage === 'capture').map(error => error.path)); }
  catch (error) { if (error.code === 'ENOENT') return new Set(); throw error; }
}

function refusal(errors, earlier, maxFailedFiles) {
  const builds = errors.filter(error => error.stage === 'build'), captures = errors.filter(error => error.stage === 'capture');
  const first = captures.filter(error => !earlier.has(error.path));
  if (builds.length) return `${builds.length} project builds failed.`;
  if (first.length) return `${first.length} files failed capture for the first time; the next pass captures them again.`;
  if (captures.length > maxFailedFiles) return `${captures.length} files failed capture twice; a publication leaves out at most ${maxFailedFiles}.`;
  return undefined;
}

async function capturePool(repository, output, lake, signal, captureProfile = capture) {
  const limits = bounds();
  const expected = await initialize(repository, output, signal), errors = [];
  const earlier = await earlierFailures(output);
  const jobs = setting('LEAN_POOL_PROFILE_JOBS', 1, true);
  if (jobs < 1 || jobs > 4) throw new Error('LEAN_POOL_PROFILE_JOBS must be 1–4');
  const work = expected.workMode ? await sampler(repository, output, lake, signal) : undefined;
  const pending = new Set((await fs.readdir(path.join(output, 'receipts')).catch(e => {
    if (e.code !== 'ENOENT') throw e;
    return [];
  })).filter(name => /^\d+\.json$/.test(name)));
  let successful = 0, writing = Promise.resolve(), buildFailures = 0;
  // Keep the previous completed pass separate from crash diagnostics. A
  // partial pass must never qualify a file for exclusion on a later retry.
  const record = async error => {
    errors.push(error);
    await fs.appendFile(path.join(output, 'failures.jsonl'), JSON.stringify({...error, at:now()})+'\n');
  };
  const progress = (stage, current) => {
    const state = {stage, current, successful, saved:successful + pending.size,
      failed:errors.length, planned:expected.files, commit:expected.commit, updatedAt:now()};
    writing = writing.then(() => writeJson(path.join(output, 'progress.json'), state));
    return writing;
  };
  // Surface widespread breakage to the repair runner before starting
  // another multi-hour project. No partial pass is eligible for publication.
  const stop = () => buildFailures >= 3 || errors.length >= Math.max(12, limits.maxFailedFiles + 1);
  for (const project of expected.projects) {
    if (stop()) break;
    if (signal.aborted) throw new Error('Capture cancelled.');
    console.log(`Building ${project.name}: ${project.files.length} modules with native Lake settings`);
    await progress('build', project.name);
    try { await buildProject(repository, output, project, lake, signal); buildFailures = 0; }
    catch (error) {
      if (signal.aborted) throw error;
      buildFailures++;
      await record({ project: project.name, stage: 'build', error: error.message });
      console.error(`Build failed for ${project.name}: ${error.message}`); continue;
    }
    let next = 0;
    async function worker() {
      while (!stop() && next < project.files.length) {
        if (signal.aborted) throw new Error('Capture cancelled.');
        const entry = project.files[next++];
        await progress('capture', entry.path);
        try {
          await captureFile(repository, output, entry, lake, signal,
            { seconds: limits.fileSeconds, memoryBytes: limits.fileMemoryBytes }, captureProfile, work);
          successful++;
        } catch (error) {
          if (signal.aborted) throw error;
          await record({path:entry.path, stage:'capture',
            reason:error instanceof ProcessLimitError ? error.limit : 'error', error:error.message});
          console.error(`Capture failed for ${entry.path}: ${error.message}`);
        }
        pending.delete(entry.id + '.json');
        if ((successful + errors.length) % 100 === 0) console.log(`Captured ${successful}/${expected.files}, failed ${errors.length}`);
      }
    }
    const results = await Promise.allSettled(Array.from({length:jobs}, worker));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }
  await writeJson(path.join(output, 'errors.json'), errors);
  const refused = refusal(errors, earlier, limits.maxFailedFiles);
  if (refused) { await progress('failed'); throw new Error(`${refused} Successful checkpoints are retained; publication refused.`); }
  for (const error of errors) console.error(`Left out of the publication: ${error.path}: ${REASONS[error.reason]}`);
  await progress('audit'); await finish(repository, output, expected, signal, errors, limits, work); await progress('complete');
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 2) throw new Error('Usage: node scripts/capture-whole-pool.cjs REPOSITORY RECORDING_DIRECTORY');
  const controller = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { process.exitCode = signal === 'SIGINT' ? 130 : 143; controller.abort(); });
  await capturePool(path.resolve(args[0]), path.resolve(args[1]), process.env.LAKE || 'lake', controller.signal);
}

module.exports = { inventory, capturePool, captureFile, conclude, audit, completed, buildProject, bounds, refusal,
  setupPath, summaryPath, writeJson, readJson, fileDigest, now, REASONS };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode ||= 1; });
