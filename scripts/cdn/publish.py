"""Publish only qualified public files from a green main CI, packages first."""
import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import tarfile
import tempfile
import time

from cloud import CloudError, credentials, oss, rpc

BASE = "https://downloads.zioon.tech/adc"
BUCKET = "adc-zioon-downloads"
REPOSITORY = "zioon-tech/adc"
IMMUTABLE = re.compile(r"-[a-f0-9]{16}\.(?:tar\.gz|tgz|zip|apk)$")
PUBLIC = {
    "node": re.compile(r"(?:install\.(?:sh|ps1)|manifest(?:-v2)?\.json|SHA256SUMS|adc-[0-9A-Za-z._+-]+-(?:darwin|linux|win32)-(?:arm64|x64)-[a-f0-9]{16}\.(?:tar\.gz|zip))$"),
    "sdk": re.compile(r"(?:manifest\.json|SHA256SUMS|adc-client-[0-9A-Za-z._+-]+-[a-f0-9]{16}\.tgz)$"),
    "skills": re.compile(r"(?:manifest\.json|index\.json|legacy-index\.json|agent-device-cloud(?:-[0-9A-Za-z._+-]+-[a-f0-9]{16})?\.zip)$"),
    "plugins": re.compile(r"(?:index\.json|checksums\.txt|agent-device-cloud-[a-z]+(?:-[0-9A-Za-z._+-]+-[a-f0-9]{16})?\.zip|agent-device-cloud-cline\.mjs)$"),
    "android": re.compile(r"(?:manifest\.json|preview\.apk|adc-mobile-node-[0-9A-Za-z._+-]+-[a-f0-9]{16}\.apk)$")
}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def extract(archive, manifest, component, run_id, commit):
    data = archive.read_bytes()
    if (manifest.get("repository") != REPOSITORY or manifest.get("component") != component or
            manifest.get("product") != "adc" or manifest.get("schema") != 1 or
            str(manifest.get("ciRun")) != run_id or manifest.get("commit") != commit or
            len(data) != manifest.get("archiveBytes") or sha(data) != manifest.get("archiveSha256")):
        raise RuntimeError("Artifact provenance or archive integrity mismatch")
    files = {}
    with tarfile.open(archive, "r:gz") as tar:
        for entry in tar:
            path = PurePosixPath(entry.name)
            if path.is_absolute() or ".." in path.parts:
                raise RuntimeError("Unsafe artifact path")
            parts = path.parts
            if component == "service" and parts[:1] == ("dist",):
                parts = parts[1:]
            elif component == "service":
                continue
            groups = {"node", "sdk"} if component == "client-tools" else {"skills", "plugins", "android"}
            if len(parts) != 2 or parts[0] not in groups or entry.isdir():
                continue
            group, file = parts
            if not PUBLIC[group].fullmatch(file) or not entry.isfile() or entry.size > 100 * 1024 * 1024:
                raise RuntimeError("Unexpected public artifact entry: " + entry.name)
            key = group + "/" + file
            if key in files:
                raise RuntimeError("Duplicate public artifact entry")
            files[key] = tar.extractfile(entry).read()
    return files


def validate(files):
    records = []
    for name in ["node/manifest.json", "node/manifest-v2.json", "sdk/manifest.json",
                 "skills/manifest.json", "plugins/index.json", "android/manifest.json"]:
        if not any(key.startswith(name.split("/")[0] + "/") for key in files):
            continue
        if name not in files:
            raise RuntimeError("Missing release manifest: " + name)
        item = json.loads(files[name])
        group = name.split("/")[0]
        if group == "node":
            records += [(group, record) for record in item["archives"].values()]
        elif group in {"sdk", "skills"}:
            records.append((group, item["archive"]))
        elif group == "plugins":
            records += [(group, record) for record in item["plugins"]]
        else:
            record = dict(item["apk"], file=PurePosixPath(item["apk"]["url"]).name)
            records.append((group, record))
    qualified = set()
    for group, record in records:
        file = record["file"]
        if PurePosixPath(file).name != file or not IMMUTABLE.search(file):
            raise RuntimeError("Manifest must reference an immutable filename")
        key = group + "/" + file
        body = files[key]
        if len(body) != record["bytes"] or sha(body) != record["sha256"]:
            raise RuntimeError("Public package integrity mismatch: " + key)
        qualified.add(key)
    actual = {key for key in files if IMMUTABLE.search(key)}
    if actual != qualified:
        raise RuntimeError("Unqualified immutable package")
    # Every mutable package alias must equal qualified bytes.
    for key, body in files.items():
        if key.endswith((".zip", ".apk")) and not IMMUTABLE.search(key):
            group = key.split("/")[0]
            if not any(files[name] == body for name in qualified if name.startswith(group + "/")):
                raise RuntimeError("Alias does not match a qualified package")


def adapt(files):
    files = dict(files)
    # Install scripts are mutable entrypoints; signed/compressed packages are unchanged.
    if "node/install.sh" in files:
        shell = files["node/install.sh"].decode()
        shell, count = re.subn(r"^download_url='[^']*'", "download_url='" + BASE + "/node'", shell,
                               count=1, flags=re.M)
        if count != 1:
            raise RuntimeError("Missing shell installer source setting")
        files["node/install.sh"] = shell.encode()
        windows = files["node/install.ps1"].decode()
        windows, count = re.subn(r"^\$DefaultDownloadUrl = '[^']*'",
                                 "$DefaultDownloadUrl = '" + BASE + "/node'", windows, count=1, flags=re.M)
        if count != 1:
            raise RuntimeError("Missing Windows installer source setting")
        files["node/install.ps1"] = windows.encode()
    if "skills/index.json" in files:
        index = json.loads(files["skills/index.json"])
        for skill in index["skills"]:
            skill["url"] = BASE + "/skills/" + PurePosixPath(skill["url"]).name
        files["skills/index.json"] = (json.dumps(index, indent=2) + "\n").encode()
    if "android/manifest.json" in files:
        release = json.loads(files["android/manifest.json"])
        release["apk"]["url"] = BASE + "/android/" + PurePosixPath(release["apk"]["url"]).name
        files["android/manifest.json"] = (json.dumps(release, ensure_ascii=False, indent=2) + "\n").encode()
    return files


def content_type(key):
    for suffix, value in [(".json", "application/json"), (".zip", "application/zip"),
                          (".tgz", "application/gzip"), (".gz", "application/gzip"),
                          (".apk", "application/vnd.android.package-archive"),
                          (".mjs", "text/javascript; charset=utf-8")]:
        if key.endswith(suffix):
            return value
    return "text/plain; charset=utf-8"


def put(key, data, auth, immutable, provenance):
    key = "adc/" + key
    metadata = {"Content-Type": content_type(key),
                "Cache-Control": "public, max-age=31536000, immutable" if immutable else "no-cache",
                "x-oss-meta-sha256": sha(data),
                "x-oss-meta-ci-run": provenance["ciRun"],
                "x-oss-meta-commit": provenance["commit"]}
    if immutable:
        # Forbid overwrite atomically even if another writer publishes concurrently.
        metadata["x-oss-forbid-overwrite"] = "true"
    try:
        oss(BUCKET, key, auth, "PUT", data, metadata)
    except CloudError as error:
        if not (immutable and error.status == 409 and error.code == "FileAlreadyExists"):
            raise
    body, headers, _ = oss(BUCKET, key, auth)
    if sha(body) != sha(data) or headers.get("Cache-Control") != metadata["Cache-Control"]:
        raise RuntimeError("Published object mismatch: " + key)
    print(json.dumps({"key": key, "bytes": len(data), "sha256": sha(data),
                      "immutable": immutable}), flush=True)


def cdn(action, parameters, auth):
    return rpc("cdn.aliyuncs.com", "2018-05-10", action, parameters, auth)


def wait_task(task_id, auth, object_type):
    deadline = time.monotonic() + 600
    while True:
        result = cdn("DescribeRefreshTasks", {
            "TaskId": task_id, "PageSize": 100,
            "DomainName": "downloads.zioon.tech", "ObjectType": object_type
        }, auth)
        tasks = result.get("Tasks", {}).get("CDNTask", [])
        if any(task["Status"] in {"Failed", "Timeout", "Canceled"} for task in tasks):
            raise RuntimeError("CDN task failed: " + task_id)
        if tasks and all(task["Status"] == "Complete" for task in tasks):
            return
        if time.monotonic() >= deadline:
            raise RuntimeError("CDN task deadline exceeded: " + task_id)
        time.sleep(3)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--ci-run", required=True)
    parser.add_argument("--staged-artifacts", type=Path)
    parser.add_argument("--check-only", action="store_true")
    args = parser.parse_args()
    if not args.ci_run.isdecimal():
        raise RuntimeError("Expected numeric CI run ID")
    run = json.loads(subprocess.check_output(["gh", "api", f"repos/{REPOSITORY}/actions/runs/{args.ci_run}"]))
    workflow = json.loads(subprocess.check_output(["gh", "api", f"repos/{REPOSITORY}/actions/workflows/{run['workflow_id']}"]))
    if (run["conclusion"] != "success" or run["status"] != "completed" or run["head_branch"] != "main" or
            run["event"] not in {"push", "workflow_dispatch"} or workflow["path"] != ".github/workflows/ci.yml"):
        raise RuntimeError("Only a successful main ADC CI can publish downloads")
    with tempfile.TemporaryDirectory(prefix="adc-download-publish-") as tmp:
        folder = args.staged_artifacts or Path(tmp)
        files = {}
        components = ["client-tools", "service"]
        if not args.staged_artifacts:
            artifacts = json.loads(subprocess.check_output(
                ["gh", "api", f"repos/{REPOSITORY}/actions/runs/{args.ci_run}/artifacts?per_page=100"]))
            names = {artifact["name"] for artifact in artifacts["artifacts"] if not artifact["expired"]}
            components = [component for component in components
                          if f"adc-{component}-{run['head_sha']}" in names]
            if not components:
                print(json.dumps({"status": "no_download_components", "ciRun": args.ci_run}))
                return
        for component in components:
            archive = folder / f"{component}-release.tgz"
            manifest_path = folder / f"{component}-manifest.json"
            if not args.staged_artifacts:
                target = folder / component
                subprocess.check_call(["gh", "run", "download", args.ci_run, "--repo", REPOSITORY,
                                       "--name", f"adc-{component}-{run['head_sha']}", "--dir", str(target)])
                archive, manifest_path = target / "release.tgz", target / "manifest.json"
            files.update(extract(archive, json.loads(manifest_path.read_text()),
                                 component, args.ci_run, run["head_sha"]))
        validate(files)
        files = adapt(files)
        provenance = {"repository": REPOSITORY, "commit": run["head_sha"], "ciRun": args.ci_run}
        print(json.dumps({"validatedFiles": len(files), **provenance}), flush=True)
        if args.check_only:
            return
        auth = credentials()
        immutable = sorted(key for key in files if IMMUTABLE.search(key))
        for key in immutable:
            put(key, files[key], auth, True, provenance)
        # Scope=global: omit Area so preheat covers the domain's full scope.
        warm = cdn("PushObjectCache", {"ObjectPath": "\n".join(BASE + "/" + key for key in immutable)}, auth)
        print(json.dumps({"preheat": warm}), flush=True)
        wait_task(warm["PushTaskId"], auth, "preload")
        for key in sorted(set(files) - set(immutable)):
            put(key, files[key], auth, False, provenance)
        previous = {}
        try:
            body, _, _ = oss(BUCKET, "adc/release.json", auth)
            previous = json.loads(body)
        except CloudError as error:
            if error.status != 404 or error.code != "NoSuchKey":
                raise
        entries = {entry["path"]: entry for entry in previous.get("files", [])}
        # A component build replaces that group's aliases/manifests. Historical
        # immutable URLs stay stored, while the current verification list is pruned.
        groups = {key.split("/")[0] for key in files}
        entries = {key: entry for key, entry in entries.items() if key.split("/")[0] not in groups}
        entries.update({key: {"path": key, "sha256": sha(body), "bytes": len(body)}
                        for key, body in files.items()})
        sources = dict(previous.get("sources", {}))
        sources.update({group: provenance for group in groups})
        release = dict(provenance, sources=sources, files=[entries[key] for key in sorted(entries)])
        put("release.json", (json.dumps(release, indent=2) + "\n").encode(), auth, False, provenance)
        refresh = cdn("RefreshObjectCaches", {
            "ObjectPath": "\n".join(BASE + "/" + key for key in sorted(set(files) - set(immutable))) +
                          "\n" + BASE + "/release.json", "ObjectType": "File"}, auth)
        print(json.dumps({"refresh": refresh, **provenance}), flush=True)
        wait_task(refresh["RefreshTaskId"], auth, "file")
        if os.environ.get("GITHUB_STEP_SUMMARY"):
            with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as output:
                output.write(f"Published {len(files)} verified files from ADC CI {args.ci_run} "
                             f"({run['head_sha']}).\n\nPreheat: `{warm}`\n\nRefresh: `{refresh}`\n")


if __name__ == "__main__":
    main()
