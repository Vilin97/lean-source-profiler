"""Compress measured wall partitions and sampled CPU paths for the pool viewer."""

import gzip
import json
import math
import re
from collections import defaultdict
from pathlib import Path


def assignments(work):
    """Yield disjoint path weights. Empty samples leave phase CPU unassigned."""
    for path, ms in work["wall"]:
        yield "wall", path, ms, 0
    for row in work.get("cpu", []):
        name, ms, n = row["name"], row["cpuMs"], row["samples"]
        if n != sum(count for _, count in row["stacks"]) or not 0 <= row["truncated"] <= n:
            raise ValueError("Inconsistent sample counts")
        if not n:
            yield "cpu", name + "/No samples", ms, 0
        for path, count in row["stacks"]:
            if not isinstance(count, int) or count <= 0:
                raise ValueError("Invalid sample weight")
            yield "cpu", name + "/" + (path or "Unclassified"), ms * count / n, count


    yield from counted(work.get("counts"))


def counted(counts):
    """Divide a counting run's totals over its stacks, like CPU time over its samples."""
    if counts is None:
        return
    for row in counts["phases"]:
        name, instructions, n = row["name"], row["instructions"], row["samples"]
        if n != sum(count for _, count, _ in row["stacks"]) or not 0 <= row["truncated"] <= n:
            raise ValueError("Inconsistent count samples")
        if instructions and not n:
            yield "instructions", name + "/No samples", instructions, 0
        for path, count, _ in row["stacks"] if instructions else []:
            yield "instructions", name + "/" + (path or "Unclassified"), instructions * count / n, count
    # Only elaboration has a heartbeat total, so only its samples share it.
    stacks = counts["phases"][-1]["stacks"]
    sampled = sum(heartbeats for _, _, heartbeats in stacks)
    if counts["heartbeats"] and not sampled:
        yield "heartbeats", "Frontend/No samples", counts["heartbeats"], 0
    for path, count, heartbeats in stacks if sampled else []:
        if heartbeats:
            yield ("heartbeats", "Frontend/" + (path or "Unclassified"),
                   counts["heartbeats"] * heartbeats / sampled, count)


class WorkReport:
    """Intern common paths once and load only one project's files on demand."""

    def __init__(self):
        self.keys = {}
        self.projects = defaultdict(list)
        self.totals = defaultdict(lambda: defaultdict(lambda: [0.0, 0]))
        self.truncated = defaultdict(int)

    def add(self, project, source, work, elapsed):
        rows = []
        wall = 0
        for kind, path, ms, count in assignments(work):
            if not math.isfinite(ms) or ms < 0 or not re.fullmatch(
                r"[A-Za-z][a-zA-Z0-9 ._]*(?:/[A-Za-z][a-zA-Z0-9 ._]*)*", path
            ):
                raise ValueError("Invalid work assignment")
            if kind == "wall":
                wall += ms
            if not ms and not count:
                continue
            key = self.keys.setdefault((kind, path), len(self.keys))
            rows.append([key, round(ms, 6), count])
            total = self.totals[project][key]
            total[0] += ms
            total[1] += count
        if not math.isclose(elapsed, wall, abs_tol=0.002):
            raise ValueError(f"Wall partitions do not cover {source}")
        truncated = sum(row["truncated"] for row in work.get("cpu", []))
        self.projects[project].append([source, rows, truncated])
        self.truncated[project] += truncated

    def write(self, destination: Path, commit: str, completed: str):
        root = destination / "data" / "work"
        root.mkdir(parents=True, exist_ok=True)
        projects = []
        for i, project in enumerate(sorted(self.projects)):
            files = sorted(self.projects[project])
            write(root / f"{i}.json.gz", [commit, files])
            totals = [[k, round(ms, 6), n] for k, (ms, n) in self.totals[project].items()]
            projects.append([project, totals, self.truncated[project], len(files)])
        report = dict(commit=commit, completed=completed, keys=list(self.keys), projects=projects)
        write(root / "index.json.gz", report)


def write(path, data):
    encoded = json.dumps(data, separators=(",", ":"), allow_nan=False).encode()
    path.write_bytes(gzip.compress(encoded, compresslevel=6, mtime=0))
