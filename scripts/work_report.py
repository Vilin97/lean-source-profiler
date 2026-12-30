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


MEASURES = ("cpu", "instructions", "heartbeats")


def rounded(value):
    """Five digits: more would double the download and show nowhere."""
    value = float(f"{value:.5g}")
    return int(value) if value.is_integer() else value


class Measure:
    """Intern common paths once and load only one project's files on demand."""

    def __init__(self):
        self.keys = {}
        self.projects = defaultdict(list)
        self.totals = defaultdict(lambda: defaultdict(lambda: [0.0, 0]))
        self.truncated = defaultdict(int)

    def add(self, project, source, rows, truncated):
        keyed = []
        for path, amount, count in rows:
            key = self.keys.setdefault(path, len(self.keys))
            keyed.append([key, rounded(amount), count])
            total = self.totals[project][key]
            total[0] += amount
            total[1] += count
        self.projects[project].append([source, keyed, truncated])
        self.truncated[project] += truncated

    def write(self, root: Path, name: str, details: dict):
        root.mkdir(parents=True, exist_ok=True)
        projects = []
        for i, project in enumerate(sorted(self.projects)):
            files = sorted(self.projects[project])
            write(root / f"{i}.json.gz", [details["commit"], files])
            totals = [[key, rounded(amount), n] for key, (amount, n) in self.totals[project].items()]
            projects.append([project, totals, self.truncated[project], len(files)])
        keys = [[name, path] for path in self.keys]
        write(root / "index.json.gz", {**details, "keys": keys, "projects": projects})


class WorkReport:
    """One report per measure, because the viewer shows one at a time."""

    def __init__(self):
        self.measures = {name: Measure() for name in MEASURES}

    def add(self, project, source, work, elapsed):
        rows = {name: [] for name in MEASURES}
        wall = 0
        for kind, path, amount, count in assignments(work):
            if not math.isfinite(amount) or amount < 0 or not re.fullmatch(
                r"[A-Za-z][a-zA-Z0-9 ._]*(?:/[A-Za-z][a-zA-Z0-9 ._]*)*", path
            ):
                raise ValueError("Invalid work assignment")
            if kind == "wall":
                wall += amount
            elif amount or count:
                rows[kind].append((path, amount, count))
        if not math.isclose(elapsed, wall, abs_tol=0.002):
            raise ValueError(f"Wall partitions do not cover {source}")
        phases = {"cpu": work.get("cpu", [])}
        for name, measure in self.measures.items():
            recorded = phases.get(name, work.get("counts", {}).get("phases", []))
            measure.add(project, source, rows[name], sum(row["truncated"] for row in recorded))

    def write(self, destination: Path, commit: str, completed: str):
        root = destination / "data" / "work"
        recorded = {name: measure for name, measure in self.measures.items() if measure.keys}
        details = {"commit": commit, "completed": completed}
        for name, measure in recorded.items():
            measure.write(root / name, name, details)
        root.mkdir(parents=True, exist_ok=True)
        write(root / "index.json.gz", {**details, "measures": list(recorded)})


def write(path, data):
    encoded = json.dumps(data, separators=(",", ":"), allow_nan=False).encode()
    path.write_bytes(gzip.compress(encoded, compresslevel=6, mtime=0))
