# Changelog

## Unreleased

- Count the CPU instructions and heartbeats of every file, declaration, linter and type of work in a second, untraced compilation (`count` in `capture.ts`, `LEAN_POOL_PROFILE_COUNTS=1`), and offer them as widths in both views of the pool explorer.
- Record the whole pool in shares on many machines (`scripts/pool-shard.cjs`) and publish the recording from LeanPool's workflow artifact.
- Show the pool’s type of work as a CPU-time waterfall in which each sample has one type, and name the largest cost. The elapsed-time view and the focus menu are gone.
- Keep the default typeclass heartbeat budget finite during capture (four times Lean's) instead of lifting it: a search that natively fails at the budget and is recovered from did not end, and one capture held 80 GB.
- Stop a capture process at a time or memory limit (`limits` in `capture`, `runProcess`).
- Whole-pool recordings bound every file, capture a failed file again in the next pass, and publish without the few files that fail twice, naming them in the session and the coverage audit.

## 0.2.0

- Capture directories and projects sequentially, with exclusions, checkpoints, explicit failures and cancellation preservation.
- Add session manifests and a compact JSONL index for file, folder, declaration and tactic queries.
- Retain semantic declaration ranges and asynchronous proof scopes below trace thresholds.
- Add a local standalone repository viewer with percentage drill-down, rankings, source bars and nested operations.
- Browse session files for VS Code overlays and open the standalone viewer from the extension.
- Share a capture lock across commands and cancel detached Lean processes on SIGINT/SIGTERM.

## 0.1.0

- Capture Lean elaboration using retained syntax ranges without rebuilding Lean.
- Overlay source timing bars and clickable timing annotations in VS Code.
- Inspect nested operations, full trace details, and source/definition links.
- Distinguish recorded unfolding evidence from ordinary expression references.
- Hide source overlays when buffers differ from the recording.
- Provide saved JSON recordings, terminal capture/open commands, cancellation, and local VSIX installation.
- Validate source mapping against Unicode, repeated/multiline/nested tactics and OAI/LeanPool Navier–Stokes proof examples.
