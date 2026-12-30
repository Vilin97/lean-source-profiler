"""Publish audited whole-pool summaries without exposing local machine paths."""

import argparse
import gzip
import hashlib
import json
import shutil
from datetime import datetime, timezone
from pathlib import Path


FILE_FIELDS = {
    "id", "name", "kind", "path", "value", "sourceValue", "captureWallMs",
    "eventCount", "thresholdMs", "leanVersion", "profilingOptions", "exporter",
    "exporterDriverSha256",
    "captureMode", "sourceClock", "configurationMode", "moduleOptions",
    "instructions", "heartbeats", "uncounted",
}
# The only texts a file left out of the recording may carry: its diagnostics hold local paths.
PUBLIC_ERRORS = {
    "Capture stopped at the time limit.", "Capture stopped at the memory limit.",
    "Capture failed.",
}
PUBLIC_UNCOUNTED = {
    None, "Counting stopped at the time limit.", "Counting stopped at the memory limit.",
    "Its single-threaded compilation failed.",
}
SESSION_FIELDS = {
    "schemaVersion", "kind", "startedAt", "completedAt", "status", "wallMs",
    "plannedFileCount", "leanVersions", "configurationMode", "excluded",
}


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def digest(content):
    return hashlib.sha256(content).hexdigest()


def source_nodes(nodes, source_path):
    """Virtualize source locations while retaining every timing and source span."""
    result = []
    for original in nodes:
        node = dict(original)
        if "range" in node:
            node["range"] = {**node["range"], "file": source_path}
        if "children" in node:
            node["children"] = source_nodes(node["children"], source_path)
        result.append(node)
    return result


def write_compressed(path, value):
    content = json.dumps(value, ensure_ascii=False, separators=(",", ":"),
                         allow_nan=False).encode("utf-8")
    compressed = gzip.compress(content, compresslevel=6, mtime=0)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(compressed)
    assert gzip.decompress(compressed) == content
    return {"sha256": digest(compressed), "bytes": len(compressed)}


def compact_lines(declarations):
    """Store each timing once. The viewer derives labels from the audited source."""
    for declaration in declarations:
        anchors = []
        for node in declaration["children"]:
            if (node["kind"] != "line" or node["children"]
                    or node["sourceValue"] != node["value"]):
                raise ValueError("Unsupported line timing")
            anchors.append([node["line"], node["value"]])
        declaration["children"] = anchors


def export_file(base, destination, entry, expected_source, report=None, sources=None):
    source = read_json(base / "full" / "summaries" / f"{entry['id']}.json")
    assert source["path"] == entry["path"]
    source_hash = digest(source["source"].encode("utf-8"))
    assert source_hash == expected_source["sha256"], entry["path"]
    if report is not None:
        report.add(entry["path"].split("/")[1].removesuffix(".lean"), entry["path"],
                   source["work"], source["value"])
    published = {key: value for key, value in source.items() if key in FILE_FIELDS}
    if sources is None:
        published["source"] = source["source"]
    published["children"] = source_nodes(source["children"], entry["path"])
    if report is not None:
        compact_lines(published["children"])
        published["lineEncoding"] = "pairs-v1"
    asset = f"data/files/{entry['id']}.json.gz"
    metadata = write_compressed(destination / asset, published)
    lines = source["source"].count("\n") + int(bool(source["source"]) and not source["source"].endswith("\n"))
    return {"id": entry["id"], "path": entry["path"], "lines": lines, "sourceSha256": source_hash,
            "asset": asset, **metadata}


def export_dataset(base, destination, sources=None):
    inventory = read_json(base / "inventory.json")
    overview = read_json(base / "full" / "overview.json")
    coverage = read_json(base / "final-coverage.json")
    session = overview["session"]
    expected = {file["path"]: file for project in inventory["projects"]
                for file in project["files"]}
    entries = session["files"]
    assert session["status"] == "complete" and coverage["result"] == "PASS"
    assert len(entries) == len(expected) == inventory["files"]
    assert {entry["path"] for entry in entries} == set(expected)
    captured = [entry for entry in entries if entry["status"] == "ok"]
    failed = [entry for entry in entries if entry["status"] == "error"]
    assert len(captured) + len(failed) == len(entries)
    assert len(failed) == coverage.get("failed", 0)
    assert all(entry["error"] in PUBLIC_ERRORS for entry in failed)
    assert all(file["error"] in PUBLIC_ERRORS for file in coverage.get("failedFiles", []))
    assert set(overview["files"]) == {entry["path"] for entry in captured}
    assert all(file.get("uncounted") in PUBLIC_UNCOUNTED for file in overview["files"].values())
    report = None
    if inventory.get("workMode"):
        from work_report import WorkReport
        report = WorkReport()
    manifests = []
    for entry in captured:
        manifests.append(export_file(base, destination, entry, expected[entry["path"]], report, sources))
        if len(manifests) % 500 == 0:
            print(json.dumps({"exported": len(manifests), "total": len(captured)}), flush=True)
    if report is not None:
        report.write(destination, inventory["commit"], session["completedAt"])
    public_session = {key: value for key, value in session.items() if key in SESSION_FIELDS}
    public_session["files"] = [
        {"id": entry["id"], "path": entry["path"], "status": entry["status"],
         **({"error": entry["error"]} if entry["status"] == "error" else {})}
        for entry in entries]
    line_counts = {file["path"]: file["lines"] for file in manifests}
    public_overview = {**overview, "session": public_session, **({"sources": sources} if sources else {}),
                       "files": {path: {**{key: value for key, value in file.items()
                                          if key in FILE_FIELDS}, "lines": line_counts[path]}
                                 for path, file in overview["files"].items()}}
    overview_asset = write_compressed(destination / "data/overview.json.gz", public_overview)
    return inventory, session, coverage, manifests, overview_asset


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("recording", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--sources", metavar="URL",
                        help="where the recorded revision's sources are public; the export then leaves them out")
    arguments = parser.parse_args()
    base, destination = arguments.recording.resolve(), arguments.destination.resolve()
    destination.mkdir(parents=True, exist_ok=True)
    inventory, session, coverage, files, overview = export_dataset(base, destination, arguments.sources)
    manifest = {
        "schemaVersion": 1, "kind": "leanpool-public-source-profile",
        "builtAt": datetime.now(timezone.utc).isoformat(),
        "commit": inventory["commit"], "profilerCommit": inventory["profilerCommit"],
        "fileCount": len(files), "failedFileCount": coverage.get("failed", 0),
        "projectGroups": len(inventory["projects"]),
        "startedAt": session["startedAt"], "completedAt": session["completedAt"],
        "elapsedMs": session["wallMs"], "overview": overview, "files": files,
        "includes": ["projects", "folders", "files", "declarations", "source-lines"],
        "rawOperationTracesIncluded": False,
    }
    if inventory.get("workMode"):
        manifest["includes"].extend(["work-cpu", "line-pairs-v1"])
        if inventory.get("countMode"):
            manifest["includes"].extend(["instructions", "heartbeats"])
        manifest["work"] = {}
        for path in sorted((destination / "data/work").rglob("*.json.gz")):
            content = path.read_bytes()
            manifest["work"][path.relative_to(destination).as_posix()] = {
                "bytes": len(content), "sha256": digest(content)
            }
    (destination / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    (destination / "coverage.json").write_text(json.dumps(coverage, indent=2) + "\n")
    badge = {"schemaVersion": 1, "label": "source profile",
             "message": session["completedAt"][:10], "color": "166a94"}
    (destination / "badge.json").write_text(json.dumps(badge, indent=2) + "\n")
    repository = Path(inventory["repository"])
    for source, target in [("LICENSE", "LEANPOOL-LICENSE"), ("NOTICE", "LEANPOOL-NOTICE")]:
        shutil.copyfile(repository / source, destination / target)
    registry = repository / "LeanPool/projects.yml"
    if registry.exists():
        shutil.copyfile(registry, destination / "projects.yml")
    else:
        shutil.copytree(repository / "LeanPool/projects", destination / "projects",
                        dirs_exist_ok=True)
    print(json.dumps({"result": "PASS", "files": len(files),
                      "compressedBytes": sum(file["bytes"] for file in files) + overview["bytes"]
                      + sum(item["bytes"] for item in manifest.get("work", {}).values()),
                      "sourceHashesVerified": len(files)}), flush=True)


if __name__ == "__main__":
    main()
