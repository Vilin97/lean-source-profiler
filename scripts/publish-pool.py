#!/usr/bin/env python3
"""Publish the newest whole-pool recording that LeanPool's workflow has finished.

LeanPool/lean-pool records the pool in its "Source profile" workflow and keeps
the export as an artifact. This repository's own workflow fetches it, so neither
repository needs a credential for the other.

A recording is hundreds of megabytes. It goes to a branch of its own, which each
publication replaces, so that this repository does not grow by every recording.
The website holds the viewer and a short manifest that names the data's commit.
"""

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import tarfile
import zipfile
from pathlib import Path

POOL = "LeanPool/lean-pool"
WORKFLOW = "source-profile.yml"
ARTIFACT = "source-profile-export"
DATA_BRANCH = "pool-data"
# GitHub refuses a push of more than 2 GB.
PUSH_BYTES = 1_000_000_000
# What the website shows of a recording without its data. The rest of docs/pool is the viewer.
SHOWN = ("coverage.json", "badge.json", "LEANPOOL-LICENSE", "LEANPOOL-NOTICE", "projects", "projects.yml")


def git(checkout, *arguments, **options):
    result = subprocess.run(["git", *arguments], cwd=checkout, check=True, text=True, stdout=subprocess.PIPE, **options)
    return result.stdout.strip()


def github(path):
    return json.loads(subprocess.run(["gh", "api", path], check=True, stdout=subprocess.PIPE).stdout)


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def candidates(runs, published=None):
    """List main's successful runs that are newer than the published one, newest first.

    A run of a fork's branch is left out: that branch can also be named main.
    """
    runs = [run for run in runs if run["conclusion"] == "success" and run["head_branch"] == "main"
            and run["event"] in ("schedule", "workflow_dispatch")
            and (run["head_repository"] or {}).get("full_name") == POOL and run["id"] > (published or 0)]
    return sorted(runs, key=lambda run: run["id"], reverse=True)


def fetch(checkout, directory):
    """Download the newest export unless it is already published."""
    published = read_json(checkout / "docs/pool/manifest.json").get("recordingRun")
    runs = github(f"repos/{POOL}/actions/workflows/{WORKFLOW}/runs?branch=main&status=success&per_page=30")["workflow_runs"]
    # A run that found nothing new or recorded only some projects has no export.
    for run in candidates(runs, published):
        artifacts = [item for item in github(f"repos/{POOL}/actions/runs/{run['id']}/artifacts?per_page=100&name={ARTIFACT}")["artifacts"]
                     if not item["expired"]]
        if artifacts:
            break
    else:
        return None
    directory.mkdir(parents=True)
    archive = directory / "export.zip"
    with archive.open("wb") as stream:
        subprocess.run(["gh", "api", f"repos/{POOL}/actions/artifacts/{artifacts[0]['id']}/zip"], check=True, stdout=stream)
    with zipfile.ZipFile(archive) as outer:
        outer.extract("export.tar", directory)
    archive.unlink()
    with tarfile.open(directory / "export.tar") as inner:
        inner.extractall(directory, filter="data")
    (directory / "export.tar").unlink()
    return directory / "export", run["id"]


def verify(export):
    """Check the export's own claims before anything is replaced."""
    manifest, coverage = read_json(export / "manifest.json"), read_json(export / "coverage.json")
    if coverage["result"] != "PASS" or len(manifest["files"]) != manifest["fileCount"]:
        raise RuntimeError("Only an audited recording can be published.")
    assets = {entry["asset"]: entry for entry in manifest["files"]}
    assets["data/overview.json.gz"] = manifest["overview"]
    assets.update(manifest.get("work", {}))
    for asset, entry in assets.items():
        content = (export / asset).read_bytes()
        if len(content) != entry["bytes"] or hashlib.sha256(content).hexdigest() != entry["sha256"]:
            raise RuntimeError(f"Changed asset: {asset}")
    return manifest


def batches(export, limit):
    """Divide the export's files into groups of at most `limit` bytes, or one file."""
    group, size = [], 0
    for path in sorted(item for item in export.rglob("*") if item.is_file()):
        if group and size + path.stat().st_size > limit:
            yield group
            group, size = [], 0
        group.append(path.relative_to(export).as_posix())
        size += path.stat().st_size
    yield group


def store(export, checkout, title, limit):
    """Replace the data branch by this export and return its commit.

    The branch shares no history with main or with the recording before.
    """
    export, directory = export.resolve(), checkout.resolve() / ".git"
    index = directory / "pool-data-index"
    index.unlink(missing_ok=True)
    environment = {**os.environ, "GIT_DIR": str(directory), "GIT_WORK_TREE": str(export), "GIT_INDEX_FILE": str(index)}
    commit = None
    for group in batches(export, limit):
        git(export, "add", "-f", "--pathspec-from-file=-", "--pathspec-file-nul", env=environment, input="\0".join(group))
        tree = git(export, "write-tree", env=environment)
        for name in ("pool", "docs"):
            tree = git(checkout, "mktree", input=f"040000 tree {tree}\t{name}\n")
        commit = git(checkout, "commit-tree", tree, "-m", title, *(["-p", commit] if commit else []))
        # The files are compressed already, so looking for similar ones only takes time.
        git(checkout, "-c", "pack.window=0", "push", "-q", "--force", "origin", f"{commit}:refs/heads/{DATA_BRANCH}")
    index.unlink()
    return commit


def show(export, destination, details):
    """Replace what the website says about the recording."""
    for name in (*SHOWN, "data"):
        source, target = export / name, destination / name
        if target.is_dir():
            shutil.rmtree(target)
        elif target.exists():
            target.unlink()
        if name == "data":
            continue
        if source.is_dir():
            shutil.copytree(source, target)
        elif source.exists():
            shutil.copyfile(source, target)
    manifest = {key: value for key, value in read_json(export / "manifest.json").items() if key not in ("files", "work")}
    (destination / "manifest.json").write_text(json.dumps({**manifest, **details}, indent=2) + "\n")


def publish(export, checkout, run=None, limit=PUSH_BYTES):
    """Push the export's data, then main. Returns main's commit, or None if it has a newer recording."""
    recording = verify(export)
    title = f"Update LeanPool source profile ({recording['commit'][:12]})"
    data = None
    for attempt in range(3):
        git(checkout, "fetch", "-q", "--depth", "1", "origin", "main")
        git(checkout, "checkout", "-q", "-f", "-B", "main", "FETCH_HEAD")
        if read_json(checkout / "docs/pool/manifest.json")["completedAt"] >= recording["completedAt"]:
            return None
        data = data or store(export, checkout, title, limit)
        show(export, checkout / "docs/pool", {"dataCommit": data, **({"recordingRun": run} if run is not None else {})})
        git(checkout, "add", "-A", "--", "docs/pool")
        git(checkout, "commit", "-q", "-m", title)
        try:
            git(checkout, "push", "-q", "origin", "main:main")
        except subprocess.CalledProcessError:
            if attempt == 2:
                raise
            continue
        return git(checkout, "rev-parse", "HEAD")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checkout", type=Path)
    parser.add_argument("directory", type=Path, help="where to download; must not exist")
    parser.add_argument("--export", type=Path, help="publish this export instead of downloading one")
    parser.add_argument("--push-bytes", type=int, default=PUSH_BYTES)
    arguments = parser.parse_args()
    found = (arguments.export, None) if arguments.export else fetch(arguments.checkout, arguments.directory)
    commit = found and publish(found[0], arguments.checkout, found[1], arguments.push_bytes)
    print(f"Published {commit}" if commit else "The newest recording is already published.")
    if output := os.environ.get("GITHUB_OUTPUT"):
        with open(output, "a", encoding="utf-8") as stream:
            stream.write(f"commit={commit or ''}\n")


if __name__ == "__main__":
    main()
