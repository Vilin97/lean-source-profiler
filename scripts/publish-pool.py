#!/usr/bin/env python3
"""Publish the newest whole-pool recording that LeanPool's workflow has finished.

LeanPool/lean-pool records the pool in its "Source profile" workflow and keeps
the export as an artifact. This repository's own workflow fetches it, so neither
repository needs a credential for the other.
"""

import argparse
import gzip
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
# GitHub Pages accepts a site of up to 1 GB.
PAGES_BUDGET = 950_000_000
# Everything the export replaces. The rest of docs/pool is the viewer.
GENERATED = ("data", "manifest.json", "coverage.json", "badge.json", "LEANPOOL-LICENSE",
             "LEANPOOL-NOTICE", "projects", "projects.yml")


def git(checkout, *arguments):
    result = subprocess.run(["git", *arguments], cwd=checkout, check=True, text=True, stdout=subprocess.PIPE)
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


def replace_generated(export, destination):
    for name in GENERATED:
        source, target = export / name, destination / name
        if target.is_dir():
            shutil.rmtree(target)
        elif target.exists():
            target.unlink()
        if source.is_dir():
            shutil.copytree(source, target)
        elif source.exists():
            shutil.copyfile(source, target)


def site_size(checkout):
    return sum(item.stat().st_size for item in (checkout / "docs").rglob("*") if item.is_file())


def pin_files(checkout, repository, budget):
    """Serve single files from the commit before, so that the site itself stays small."""
    directory = checkout / "docs/pool"
    commit = git(checkout, "rev-parse", "HEAD")
    manifest = read_json(directory / "manifest.json")
    for entry in manifest["files"]:
        entry["asset"] = f"https://raw.githubusercontent.com/{repository}/{commit}/docs/pool/{entry['asset']}"
    overview = json.loads(gzip.decompress((directory / "data/overview.json.gz").read_bytes()))
    overview["fileAssetCommit"] = commit
    content = gzip.compress(json.dumps(overview, ensure_ascii=False, separators=(",", ":")).encode(), 6, mtime=0)
    (directory / "data/overview.json.gz").write_bytes(content)
    manifest["overview"] = {"bytes": len(content), "sha256": hashlib.sha256(content).hexdigest()}
    (directory / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    shutil.rmtree(directory / "data/files")
    if site_size(checkout) > budget:
        raise RuntimeError("The recording exceeds the Pages limit even without its single files.")
    git(checkout, "add", "-A", "--", "docs/pool")
    git(checkout, "commit", "-q", "-m", "Serve single files from the commit before")


def publish(export, checkout, repository, run=None, budget=PAGES_BUDGET):
    """Commit and push the export to main. Returns the commit, or None if main has a newer one."""
    recording = verify(export)
    for attempt in range(3):
        git(checkout, "fetch", "-q", "--depth", "1", "origin", "main")
        git(checkout, "checkout", "-q", "-f", "-B", "main", "FETCH_HEAD")
        if read_json(checkout / "docs/pool/manifest.json")["completedAt"] >= recording["completedAt"]:
            return None
        replace_generated(export, checkout / "docs/pool")
        if run is not None:
            path = checkout / "docs/pool/manifest.json"
            path.write_text(json.dumps({**read_json(path), "recordingRun": run}, indent=2) + "\n")
        git(checkout, "add", "-A", "--", "docs/pool")
        git(checkout, "commit", "-q", "-m", f"Update LeanPool source profile ({recording['commit'][:12]})")
        if site_size(checkout) > budget:
            pin_files(checkout, repository, budget)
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
    parser.add_argument("--budget", type=int, default=PAGES_BUDGET)
    arguments = parser.parse_args()
    found = (arguments.export, None) if arguments.export else fetch(arguments.checkout, arguments.directory)
    commit = found and publish(found[0], arguments.checkout, os.environ["GITHUB_REPOSITORY"], found[1], arguments.budget)
    print(f"Published {commit}" if commit else "The newest recording is already published.")
    if output := os.environ.get("GITHUB_OUTPUT"):
        with open(output, "a", encoding="utf-8") as stream:
            stream.write(f"commit={commit or ''}\n")


if __name__ == "__main__":
    main()
