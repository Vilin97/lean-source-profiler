# Whole LeanPool source profile

[Open the public explorer](https://vilin97.github.io/lean-source-profiler/pool/).

LeanPool is recorded weekly on an Azure VM, starting Monday at 02:00 UTC. The
explorer shows the most recent **complete, audited** recording. Its header
reports the file count, completion date and failures, and its footer identifies
the LeanPool commit, profiler commit and Lean version. The
[dataset manifest](pool/manifest.json) and [coverage audit](pool/coverage.json)
provide the current counts and provenance. The [date badge](pool/badge.json)
changes only when a new audited recording is published.

The inventory includes every Lean source file under `LeanPool/`, including files
outside each project's public entry imports. Challenge, Solution, dependencies,
hidden directories and generated root index modules are outside the scope.
Files are grouped by their first component under `LeanPool/`; root modules such
as Basic have their own group.

Click a project, folder, file, declaration and source line to descend. Use the
breadcrumbs to return and the search box to find entries at the current level.
Small bars and declarations without separate timing remain selectable in the
list. Every original source line can be selected.

## Capture and recovery

The [VM job](https://github.com/LeanPool/lean-pool/tree/main/scripts/weekly-profile)
pins current LeanPool and profiler commits, downloads the pinned Mathlib cache,
and natively builds every inventoried source module. The profiler's compact
capture retains semantic declarations, source ranges, thread IDs and source
scopes. It uses the module's native Lake setup and options without changing
source files or repository settings.

A run may take more than two days and has no runtime timeout. Successful files
are checkpointed with source, setup, recording and summary hashes. Failures
retry on the same commits and reuse valid checkpoints; interrupted jobs resume
after VM reboot. Before export, a fresh audit validates every recording and
recomputes every summary. An ordinary Git push publishes the dataset to GitHub
Pages while preserving the viewer's current HTML, JavaScript and CSS.

One file cannot hold the machine or the publication. The capture of a file is
stopped after 30 minutes or at 16 GiB of memory
(`LEAN_POOL_PROFILE_FILE_SECONDS`, `LEAN_POOL_PROFILE_FILE_MEMORY_GIB`); the
slowest of the 47,897 captures published on 2026-12-01 took 70 seconds. A file
whose capture fails is captured again in the next pass, after the VM job has
rebuilt it and its imports. A file that fails in two passes is left out: the
explorer's header counts it, the coverage panel and
[coverage audit](pool/coverage.json) name it with the reason, and its project
is shown without it. A recording leaves out at most ten files
(`LEAN_POOL_PROFILE_MAX_FAILED_FILES`); with more, or with a project that does
not build, nothing is published and the previous snapshot stays.

The first public recording, from September 2026, used detailed tracing: 7,060
files in 214 groups took 55 hours 34 minutes including builds, retries and
recovery. These historical numbers do not describe subsequent weekly captures.
The current manifest records the latest recording's elapsed time and coverage.

## What the bars measure

**Source-attributed time** partitions source-covered frontend elapsed time.
Concurrent source threads share overlapping intervals equally; the deepest
active event on each thread selects the source start line. Each interval is
counted once, so sibling widths add to their parent. A source anchor is assigned
to the smallest semantic declaration containing its range; remaining source
scopes have their own group. Shared declaration ranges have a single bar.

**LOC** counts physical source lines, including blank lines and comments. A
final newline does not add an extra line. Folder, project and pool widths sum
their files. LOC stops at files; switch to source-attributed time to explore
declarations and source-line timings. Counts are derived from the audited
source snapshots and included in the overview for immediate navigation.

File details also report frontend time, including imports and unrecorded time.
Files are captured sequentially and reload shared imports. Their sum is not the
duration of a parallel pool build.

Multiline expressions can have timing on their first line without a separate
timing on later lines. Declaration inclusive timings are shown separately and
can overlap; the bars use the partition above. Timings include instrumentation
and VM scheduling overhead and are not independently sampled per-line CPU
times or heartbeat counts. [Capture and clock definitions](LOW-OVERHEAD.md).

## Reproduce a recording and export

With Node.js 20+, Python 3, Git and the project's installed Lean toolchain:

```sh
npm ci
npm run build
# From the pinned LeanPool checkout, build/download the Mathlib cache first:
# lake exe cache get
node scripts/capture-whole-pool.cjs /path/to/lean-pool /data/whole-pool-recording
python3 scripts/export-whole-pool.py /data/whole-pool-recording /data/public-pool
```

The capture command resumes an existing recording only if its pinned source
inventory, project configuration and profiler commit are unchanged. The export
requires an audited recording that accounts for every inventoried file,
verifies source hashes and writes deterministic gzip assets. Its manifest records each public asset's size and SHA256.

The public snapshot preserves source text, declarations, ranges and timing
anchors, with repository-relative paths. Raw captures and build receipts stay
on the VM. Original source headers, LeanPool's license, notices and project
registry are retained; the profiler's MIT license does not replace their
licenses or attribution. The viewer fetches fresh snapshots and clears cached
file summaries when reloading.

## Work inside Lean

Select [Type of work](pool/?view=work) in the weekly explorer. Switching views carries the selected project or file between source and work breakdowns from the same snapshot. Select a project or file, or focus on
an operation across callers. The times in the focus menu include descendants
and can overlap. Within one scope, the child rows and self partition the parent.

The elapsed view splits each compact frontend clock at the end of imports.
Overlapping threads share each interval equally. The deepest retained scope on
each thread receives its share. Compact mode omits most internal operations,
so elapsed times for typeclass search and similar operations are incomplete.
The first dataset uses the 47,897 audited compact recordings of December 1,
with raw and source hashes verified.

The CPU view measures process CPU across threads at the header, import and
frontend boundaries. SIGPROF samples native stacks at a nominal 100 Hz of
process CPU time. GNU nm resolves Lean shared-library offsets locally. Only
category paths, times, counts and truncation totals are exported. Sample
proportions divide each phase's measured CPU. A phase with no samples retains
its measured time. Each path keeps the first appearance of each category in
caller order. Inlining, signal delivery across threads, missing symbols, stack
truncation at 512 frames and profiling overhead limit attribution. Samples do
not measure invocation counts. Lake builds, startup, setup loading, JSON export
and time waiting on IO are outside the CPU measurement.

The first CPU preview covers 11 selected files from LeanPool commit
`92a066c86746`, including previously incomplete captures. The files were
chosen to exercise different projects. Their costs cannot estimate pool-wide
shares. The next audited weekly publication replaces the preview.

On Linux set `LEAN_POOL_PROFILE_WORK=1` before the first pass. Install a C
compiler, GNU nm, libunwind.so.8 with development headers (libunwind-dev)
and a Lean shared library with symbols. The collector walks the interrupted
thread from the signal context with a local cursor. It avoids the per-thread
fast backtrace cache, which could hang during a capture.
`LEAN_POOL_PROFILE_JOBS` controls parallel captures per built project (1–4,
default 1). The private failures.jsonl journal survives interruptions.
Three consecutive build failures or a cluster of capture failures end the
pass early so the runner can repair dependencies. The normal coverage and
publication checks still apply.

Work-enabled snapshots use `lineEncoding: "pairs-v1"` in each file asset.
A declaration's line children are pairs of one-based line number and original
attributed milliseconds. Both line weights equal that value. The viewer
reconstructs the label from the stored source. Existing object-based
recordings remain readable. The manifest also lists sizes and SHA256 hashes
for the work index and project shards.

The work viewer stores the metric, focus, project, file and expanded path in
the URL. Copy it to share a breakdown. Links follow the latest published
snapshot. The CPU preview uses an earlier source revision, so direct source
links are available only for files matching the main recording.

For larger recordings, the publisher keeps file assets in an immutable
parent commit so the deployed site fits the
[Pages size limit](https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits).
In that case the overview supplies `fileAssetCommit` and the manifest lists
absolute asset URLs at that revision. Opening a file fetches its original
gzip bytes from the profiler repository. Browsing project totals and the
work profile requires only the Pages deployment.
