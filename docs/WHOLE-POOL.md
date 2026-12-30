# Whole LeanPool source profile

[Open the public explorer](https://vilin97.github.io/lean-source-profiler/pool/).

LeanPool is recorded daily on GitHub's ARM runners. The explorer shows the most recent **complete, audited** recording. Its header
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

LeanPool's [Source profile workflow](https://github.com/LeanPool/lean-pool/blob/main/.github/workflows/source-profile.yml)
picks the newest commit of `main` whose build its CI has saved, and divides the
files among many runners by the time they took in the last recording. Each runner
restores that build, so nothing in the pool is compiled except the small linter
plugin. The profiler's compact capture retains semantic declarations, source
ranges, thread IDs and source scopes. It uses the module's native Lake setup and
options without changing source files or repository settings.

Every file is compiled twice. The first run is traced and gives the times. The
second has no tracing and one thread, and [counts instructions and
heartbeats](#instructions-and-heartbeats).

A last job joins the shares. It requires exactly one summary for every
inventoried file, with the hash its runner recorded, or a named failure. This
repository's [publishing workflow](../.github/workflows/publish-pool.yml) looks
every hour for a finished recording, checks the hash of every asset, puts the
data on the branch `pool-data` and points the website at it.

One file cannot hold the machine or the publication. The capture of a file is
stopped after 30 minutes or at 12 GiB of memory
(`LEAN_POOL_PROFILE_FILE_SECONDS`, `LEAN_POOL_PROFILE_FILE_MEMORY_GIB`); the
slowest of the 47,897 captures published on 2026-12-01 took 70 seconds. A file
whose capture fails is captured once more at the end, alone on the runner. A
file that fails twice is left out: the
explorer's header counts it, the coverage panel and
[coverage audit](pool/coverage.json) name it with the reason, and its project
is shown without it. A recording leaves out at most ten files
(`LEAN_POOL_PROFILE_MAX_FAILED_FILES`); with more, nothing is published and the
previous snapshot stays.

A few proofs only compile with Lean's parallel elaboration, so their file fails in
the second, single-threaded run. Such a file keeps its times and has no
instructions or heartbeats. The coverage panel and the coverage audit name it, and
a recording may have at most 100 (`LEAN_POOL_PROFILE_MAX_UNCOUNTED_FILES`).

The first public recording, from September 2026, used detailed tracing: 7,060
files in 214 groups took 55 hours 34 minutes including builds, retries and
recovery. Until December 2026 an Azure VM made the recordings, without counts.
The current manifest records the latest recording's elapsed time and coverage.

## What the bars measure

**Source-attributed time** partitions source-covered frontend elapsed time.
Concurrent source threads share overlapping intervals equally; the deepest
active event on each thread selects the source start line. Each interval is
counted once, so sibling widths add to their parent. A source anchor is assigned
to the smallest semantic declaration containing its range; remaining source
scopes have their own group. Shared declaration ranges have a single bar.

**CPU instructions** and **heartbeats** measure the same work without a clock, so
two recordings can be compared even when they ran on machines of different speed
or load. They stop at declarations. [How they are counted](#instructions-and-heartbeats).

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
and scheduling overhead and are not independently sampled per-line CPU times.
Runners differ in speed, so compare files of two recordings by instructions or
heartbeats rather than by time. [Capture and clock definitions](LOW-OVERHEAD.md).

## Instructions and heartbeats

The second compilation of a file has no tracing and elaborates on one thread
(`Elab.async=false`), so background work cannot change the order of allocations.

**CPU instructions** come from the processor's own counter, in user mode, over
all threads of the process. The counter starts before the header and stops after
the last command, so a file's total includes loading its imports. They need a
processor and a kernel that allow it. GitHub's ARM runners do; most of its x86
runners and Azure VMs do not, and recordings made there have no instructions.

**Heartbeats** are Lean's own count of small allocations, in the unit of
`maxHeartbeats` (1,000 allocations). They cover commands and linters. Parsing
and loading imports are left out.

Both are read around every top-level command and every linter. A command's cost
goes to the first declaration it defines; commands that define none are in "Other
source scopes". "Linters" is a separate group. For instructions, "Imports and
unrecorded frontend" is the rest of the file's total.

[Type of work](pool/?view=work) divides both by samples. Each thread records its
stack after every 50 million instructions it executes, with the heartbeats since
its last sample. The totals are exact counts. The division is an estimate, and it
is rough for a single small file.

To record counts yourself, set `LEAN_POOL_PROFILE_COUNTS=1` together with
`LEAN_POOL_PROFILE_WORK=1`. Instructions also need
`sysctl kernel.perf_event_paranoid=1` or lower.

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

To divide the work among machines that already have the pool's build in `.lake`,
use `scripts/pool-shard.cjs plan`, `capture` and `merge` in place of the capture
command. The capture command resumes an existing recording only if its pinned source
inventory, project configuration and profiler commit are unchanged. The export
requires an audited recording that accounts for every inventoried file,
verifies source hashes and writes deterministic gzip assets. Its manifest records each public asset's size and SHA256.

With `--sources URL` the export leaves the source text out, and the viewer reads
it from that address, which must serve the recorded revision. The published
recording does so, because source text was more than half of its size.

The public snapshot preserves source text or its address, declarations, ranges and timing
anchors, with repository-relative paths. Raw captures are deleted on the runner
once summarized. Original source headers, LeanPool's license, notices and project
registry are retained; the profiler's MIT license does not replace their
licenses or attribution. The viewer fetches fresh snapshots and clears cached
file summaries when reloading.

## Work inside Lean

Select [Type of work](pool/?view=work) in the explorer. It draws process
CPU time, instructions or heartbeats as the same waterfall as the source view: type of work, then projects,
folders and files. A line above the bars names the largest cost and the places
that hold half of it. Choose a project, or switch from the source view with a
project or file selected, to see only its work.

Each sample counts as one type of work, so the bars below a bar add up to it.
The first match in this order wins: imports, kernel checking, typeclass
inference, unification, simp, other tactics, compilation, parsing, other
elaboration. Kernel checks are divided by whether a tactic is on the recorded
stack. The grouping happens in the viewer. The dataset keeps the full category
paths.

The recorder measures process CPU across threads at the header, import and
frontend boundaries. SIGPROF samples native stacks at a nominal 100 Hz of
process CPU time. GNU nm resolves Lean shared-library offsets locally. Only
category paths, times, counts and truncation totals are exported. Sample
proportions divide each phase's measured CPU. A phase with no samples retains
its measured time. Each path keeps the first appearance of each category in
caller order. Inlining, signal delivery across threads, missing symbols, stack
truncation (at 2,048 frames on ARM and 512 elsewhere) and profiling overhead limit attribution. Samples do
not measure invocation counts. Lake builds, startup, setup loading, JSON export
and time waiting on IO are outside the CPU measurement.

On Linux set `LEAN_POOL_PROFILE_WORK=1` before the first pass. Install a C
compiler, GNU nm and a Lean shared library with symbols; on x86 also
libunwind.so.8 with development headers (libunwind-dev). The collector walks the
interrupted thread from the signal context. On ARM it follows frame pointers,
because libunwind hung or crashed there in a signal handler. On x86 it uses a
local libunwind cursor and avoids the per-thread fast backtrace cache, which
could hang during a capture.
`LEAN_POOL_PROFILE_JOBS` controls parallel captures per built project (1–4,
default 1). The private failures.jsonl journal survives interruptions.
Three consecutive build failures or a cluster of capture failures end the
pass early so the runner can repair dependencies. The normal coverage and
publication checks still apply.

Work-enabled snapshots use `lineEncoding: "pairs-v1"` in each file asset.
A declaration's line children are pairs of one-based line number and original
attributed milliseconds. Both line weights equal that value. The viewer
reconstructs the label from the stored source. Existing object-based
recordings remain readable. The export's manifest also lists sizes and SHA256 hashes
for the work files. Each measure has its own index and project files under
`data/work`, with amounts rounded to five digits.

The work viewer stores the project, file and expanded path in the URL. Copy it
to share a breakdown. Links follow the latest published snapshot.

A recording is hundreds of megabytes, so it is not kept in this repository's main
branch. Each publication replaces the branch `pool-data`, which holds the whole
export and only the newest one. The website's `manifest.json` names that
branch's commit as `dataCommit`, and the viewer reads
`docs/pool/data/…` at that commit from `raw.githubusercontent.com`. The export's
own manifest, with the size and hash of every asset, is there too. The
recordings published before December 30, 2026 remain in the history of main.
