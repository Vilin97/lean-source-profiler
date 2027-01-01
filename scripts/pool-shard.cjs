#!/usr/bin/env node
'use strict';
// Record the whole pool on many machines: `plan` divides the files, `capture`
// records one share on each machine, and `merge` checks and joins the shares
// into one recording for export-whole-pool.py.
//
// The machines do not build LeanPool. They start from the build that LeanPool's
// CI made of the same sources, restored into .lake.
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const zlib = require('node:zlib');
const { setTimeout: delay } = require('node:timers/promises');
const { ProcessLimitError, stopLargest } = require('../out/capture.js');
const pool = require('./capture-whole-pool.cjs');
const { sampler } = require('./work-profile.cjs');
const { Modules, missingDependencies, completeSetup } = require('./module-setup.cjs');
const { fileDigest, readJson, writeJson } = pool;

const PUBLISHED = path.resolve(__dirname, '../docs/pool/manifest.json');
const DATA = 'https://raw.githubusercontent.com/Vilin97/lean-source-profiler/';
// Consecutive files of a project share most imports, so they stay together in
// blocks. More blocks than machines keeps the shares even.
const BLOCKS_PER_SHARD = 12;

/** The files of the published recording, or none: without them the shares are only less even. */
async function publishedFiles() {
  try {
    const { dataCommit } = await readJson(PUBLISHED);
    const response = await fetch(`${DATA}${dataCommit}/docs/pool/data/overview.json.gz`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return JSON.parse(zlib.gunzipSync(Buffer.from(await response.arrayBuffer()))).files;
  } catch (error) {
    console.error(`Cannot read the published recording: ${error.message}`);
    return {};
  }
}

/** Seconds each file took in the published recording; others are judged by their length. */
function estimates(files, known) {
  let seconds = 0, lines = 0;
  for (const file of files) if (known[file.path]) { seconds += known[file.path].value / 1000; lines += file.lines; }
  const perLine = lines ? seconds / lines : 0.01;
  // Every file also starts two processes and loads its imports twice.
  return new Map(files.map(file => [file.path, 3 + (known[file.path] ? known[file.path].value / 1000 : perLine * file.lines)]));
}

/** Assign every file to exactly one of `count` shards of similar cost. */
function divide(projects, seconds, count) {
  const all = projects.flatMap(project => project.files);
  const limit = all.reduce((sum, file) => sum + seconds.get(file.path), 0) / count / BLOCKS_PER_SHARD;
  const blocks = [];
  for (const project of projects) {
    let block;
    for (const file of project.files) {
      if (!block || block.seconds >= limit) blocks.push(block = { seconds: 0, ids: [] });
      block.seconds += seconds.get(file.path);
      block.ids.push(file.id);
    }
  }
  const shards = Array.from({ length: count }, () => ({ seconds: 0, ids: [] }));
  for (const block of blocks.sort((a, b) => b.seconds - a.seconds)) {
    const shard = shards.reduce((least, item) => item.seconds < least.seconds ? item : least);
    shard.seconds += block.seconds;
    shard.ids.push(...block.ids);
  }
  return shards.filter(shard => shard.ids.length);
}

async function plan(repository, output, count, only = []) {
  if (!Number.isInteger(count) || count < 1 || count > 256) throw new Error('Plan 1–256 shards.');
  const expected = await pool.inventory(repository, new AbortController().signal);
  if (only.length) {
    expected.projects = expected.projects.filter(project => only.includes(project.name));
    if (expected.projects.length !== only.length) throw new Error('Unknown project in ' + only.join(', '));
    expected.files = expected.projects.reduce((sum, project) => sum + project.files.length, 0);
  }
  const seconds = estimates(expected.projects.flatMap(project => project.files), await publishedFiles());
  const shards = divide(expected.projects, seconds, count);
  await writeJson(path.join(output, 'inventory.json'), expected);
  await writeJson(path.join(output, 'shards.json'), shards);
  await writeJson(path.join(output, 'run.json'), { startedAt: pool.now() });
  return shards;
}

function shardFiles(expected, shard) {
  const byId = new Map(expected.projects.flatMap(project => project.files).map(file => [file.id, file]));
  return shard.ids.map(id => byId.get(id));
}

/** CI's saved setup files lack their import artifacts; add what Lake would list. */
async function prepareSetup(repository, modules, entry) {
  const setup = pool.setupPath(repository, entry);
  await writeJson(setup, completeSetup(modules, await readJson(setup)));
}

/**
 * Compile the dependencies that the restored build lacks. CI saves compiled
 * dependencies rarely, so a module that the pool began to use since is not there.
 */
function buildDependencies(repository, modules, entries, lake) {
  const missing = missingDependencies(modules, entries.map(entry => entry.path.replace(/\.lean$/, '').replaceAll('/', '.')));
  if (!missing.length) return missing;
  console.log(`Building ${missing.length} dependency modules that CI has not saved: ${missing.join(', ')}`);
  const { status, error } = spawnSync(lake, ['build', ...missing.map(name => '+' + name)], { cwd: repository, stdio: 'inherit' });
  // The files that need a module that failed will say so themselves.
  if (error || status) console.error(`Lake could not build them all: ${error?.message ?? 'exit ' + status}`);
  return missing;
}

// Node knows no processor names on ARM.
function processor() {
  try { return /^Model name:\s*(.+)$/m.exec(execFileSync('lscpu', { encoding: 'utf8' }))?.[1]; } catch { return undefined; }
}

// Below the first, a capture is stopped; captures only start above the second.
const MEMORY_FLOOR = 2 * 2 ** 30, MEMORY_TO_START = 4 * 2 ** 30;

/** Memory in bytes the machine can still hand out without swapping. */
async function freeMemory() {
  try { return Number(/^MemAvailable:\s+(\d+) kB$/m.exec(await fs.readFile('/proc/meminfo', 'utf8'))[1]) * 1024; }
  catch { return Infinity; } // not Linux
}

/** Stop the largest capture whenever memory runs short: a machine that runs out is lost with its whole share. */
function guardMemory(free = freeMemory, stop = stopLargest, floor = MEMORY_FLOOR, period = 500) {
  let busy = false, stopped = 0;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const left = await free();
      if (left >= floor) return;
      const largest = await stop(`the machine had ${(left / 2 ** 30).toFixed(1)} GiB left.`);
      if (!largest) return;
      stopped++;
      // Freeing many gigabytes takes a moment. Stopping another capture meanwhile would be a waste.
      for (let wait = 0; wait < 20 && await free() < floor; wait++) await delay(period / 5);
    } finally { busy = false; }
  }, period);
  return { stopped: () => stopped, end: () => clearInterval(timer) };
}

async function captureShard(repository, plans, output, index, signal) {
  const expected = await readJson(path.join(plans, 'inventory.json')), shard = (await readJson(path.join(plans, 'shards.json')))[index];
  if (!shard) throw new Error('No shard ' + index);
  if (path.resolve(repository) !== expected.repository) throw new Error('The plan was made for ' + expected.repository);
  const startedAt = pool.now(), limits = pool.bounds(), lake = process.env.LAKE || 'lake', modules = new Modules(repository);
  await fs.mkdir(output, { recursive: true });
  const entries = shardFiles(expected, shard);
  buildDependencies(repository, modules, entries, lake);
  const work = await sampler(repository, output, lake, signal), files = {}, seconds = {}, uncounted = [], errors = [];
  const jobs = Number(process.env.LEAN_POOL_PROFILE_JOBS || 2);
  let done = 0;
  async function attempt(entry, counting) {
    const began = performance.now();
    try {
      await prepareSetup(repository, modules, entry);
      const missing = await pool.captureFile(repository, output, entry, lake, signal, { seconds: limits.fileSeconds, memoryBytes: limits.fileMemoryBytes },
        undefined, work, expected.countMode ? counting : false);
      if (missing) uncounted.push({ path: entry.path, error: missing });
      files[entry.id] = await fileDigest(pool.summaryPath(output, entry));
      seconds[entry.id] = Math.round(performance.now() - began) / 1000;
    } catch (error) {
      if (signal.aborted) throw error;
      console.error(`Capture failed for ${entry.path}: ${error.message}`);
      return { path: entry.path, stage: 'capture', reason: error instanceof ProcessLimitError ? error.limit : 'error', error: error.message };
    } finally {
      // Only the summary leaves the machine, whose disk could not hold every trace.
      await fs.rm(path.join(output, 'raw', entry.id.padStart(6, '0') + '.leanprofile.json'), { force: true });
      await fs.rm(work.file(entry), { force: true });
      await fs.rm(work.countFile(entry), { force: true });
      if (++done % 50 === 0) console.log(`${pool.now()} captured ${done}/${entries.length}`);
    }
  }
  const failed = [], queue = [...entries], guard = guardMemory();
  let running = 0, broken = 0;
  try {
    await Promise.all(Array.from({ length: jobs }, async () => {
      for (let entry; (entry = queue.shift());) {
        while (running && await freeMemory() < MEMORY_TO_START) await delay(500);
        running++;
        const error = await attempt(entry, true).finally(() => { running--; });
        if (!error) continue;
        failed.push(entry);
        // So many failures are the machine's fault or the profiler's: stop before they take hours.
        if (error.reason !== 'memory' && ++broken > 2 * limits.maxFailedFiles) throw new Error(`${broken} files failed capture on this machine.`);
      }
    }));
    // A file that needs most of the machine's memory gets it to itself. One that still
    // cannot be counted keeps its times.
    for (const entry of failed) {
      const error = await attempt(entry, 'optional');
      if (error) errors.push(error);
    }
  } finally { guard.end(); }
  await writeJson(path.join(output, 'shard.json'), { index, commit: expected.commit, profilerCommit: expected.profilerCommit, startedAt, completedAt: pool.now(),
    machine: { cpu: processor(), arch: process.arch, jobs }, retried: failed.length, stoppedForMemory: guard.stopped(), files, seconds, uncounted, errors });
  return { captured: Object.keys(files).length, uncounted, errors };
}

/** Join shares. Every planned file must have exactly one untouched summary or a recorded failure. */
async function merge(plans, parts, output) {
  const expected = await readJson(path.join(plans, 'inventory.json')), shards = await readJson(path.join(plans, 'shards.json'));
  const limits = pool.bounds(), files = {}, versions = new Set(), outcome = new Map();
  await fs.mkdir(path.join(output, 'full/summaries'), { recursive: true });
  for (const [index, shard] of shards.entries()) {
    const directory = path.join(parts, String(index)), part = await readJson(path.join(directory, 'shard.json'));
    if (part.index !== index || part.commit !== expected.commit || part.profilerCommit !== expected.profilerCommit) throw new Error(`Shard ${index} belongs to another recording.`);
    const failures = new Map(part.errors.map(error => [error.path, pool.REASONS[error.reason] ?? pool.REASONS.error]));
    for (const entry of shardFiles(expected, shard)) {
      if (outcome.has(entry.path)) throw new Error(`Planned twice: ${entry.path}`);
      if (failures.has(entry.path)) { outcome.set(entry.path, { id: entry.id, path: entry.path, status: 'error', error: failures.get(entry.path) }); continue; }
      const from = pool.summaryPath(directory, entry), summary = await readJson(from);
      if (part.files[entry.id] !== await fileDigest(from) || summary.path !== entry.path) throw new Error(`Missing or changed summary: ${entry.path}`);
      if (expected.countMode && summary.heartbeats === undefined && !summary.uncounted) throw new Error(`Not counted: ${entry.path}`);
      const { source, children, work, ...metadata } = summary;
      files[entry.path] = metadata; versions.add(summary.leanVersion);
      outcome.set(entry.path, { id: entry.id, path: entry.path, status: 'ok' });
      await fs.rename(from, pool.summaryPath(output, entry));
    }
  }
  const entries = expected.projects.flatMap(project => project.files).map(file => outcome.get(file.path));
  if (entries.some(entry => !entry) || outcome.size !== expected.files) throw new Error('The shards do not cover the inventory.');
  const failed = entries.filter(entry => entry.status === 'error');
  if (failed.length > limits.maxFailedFiles) throw new Error(`${failed.length} files failed capture twice; a publication leaves out at most ${limits.maxFailedFiles}.`);
  const uncounted = Object.values(files).filter(file => file.uncounted).length;
  if (uncounted > limits.maxUncountedFiles) throw new Error(`${uncounted} files could not be counted; a publication may have ${limits.maxUncountedFiles}.`);
  for (const name of ['inventory.json', 'run.json']) await fs.copyFile(path.join(plans, name), path.join(output, name));
  await pool.conclude(output, expected, { files, entries, versions: [...versions] }, limits);
  return { files: Object.keys(files).length, uncounted, failed };
}

async function main([command, ...args]) {
  const controller = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.abort());
  const directories = args.map(argument => path.resolve(argument));
  if (command === 'plan') {
    const shards = await plan(directories[0], directories[1], Number(args[2]), (args[3] || '').split(',').filter(Boolean));
    console.log(JSON.stringify({ shards: shards.length, files: shards.map(shard => shard.ids.length), minutes: shards.map(shard => Math.round(shard.seconds / 60)) }));
  } else if (command === 'capture') {
    const result = await captureShard(directories[0], directories[1], directories[2], Number(args[3]), controller.signal);
    console.log(JSON.stringify(result));
    if (!result.captured) throw new Error('No file was captured.');
  } else if (command === 'merge') console.log(JSON.stringify(await merge(...directories)));
  else throw new Error('Usage: pool-shard.cjs plan REPOSITORY PLAN SHARDS [PROJECTS] | capture REPOSITORY PLAN OUTPUT INDEX | merge PLAN PARTS OUTPUT');
}

module.exports = { estimates, divide, plan, buildDependencies, guardMemory, captureShard, merge };
if (require.main === module) main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
