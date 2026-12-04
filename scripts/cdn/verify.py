"""Download complete public packages, check hashes, Range and cache headers."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tempfile

BASE = "https://downloads.zioon.tech/adc"
IMMUTABLE = re.compile(r"-[a-f0-9]{16}\.(?:tar\.gz|tgz|zip|apk)$")


def fetch(path, target, edge=None, headers=()):
    format_string = ('{"http_code":%{http_code},"time_total":%{time_total},'
                     '"time_starttransfer":%{time_starttransfer},"speed_download":%{speed_download},'
                     '"remote_ip":"%{remote_ip}"}')
    header_file = target.with_name(target.name + ".headers")
    command = ["curl", "--fail", "--silent", "--show-error", "--max-time", "180",
               "--dump-header", str(header_file),
               "--output", str(target), "--write-out", format_string]
    if edge:
        command += ["--resolve", "downloads.zioon.tech:443:" + edge]
    for header in headers:
        command += ["--header", header]
    result = json.loads(subprocess.check_output(command + [BASE + "/" + path]))
    response_headers = {}
    for line in header_file.read_text().splitlines():
        if line.startswith("HTTP/"):
            response_headers = {}
        elif ":" in line:
            key, value = line.split(":", 1)
            response_headers[key.lower()] = value.strip()
    result["headers"] = response_headers
    return result


def verify_cache(path, response):
    value = response["headers"].get("cache-control", "")
    directives = {item.strip().lower() for item in value.split(",")}
    expected = {"public", "max-age=31536000", "immutable"} if IMMUTABLE.search(path) else {"no-cache"}
    if directives != expected:
        raise RuntimeError("CDN cache policy mismatch: " + path + " (" + value + ")")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--edge-ip")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--platform", choices=["linux-x64", "darwin-arm64"])
    args = parser.parse_args()
    results = []
    with tempfile.TemporaryDirectory(prefix="adc-cdn-verify-") as tmp:
        file = Path(tmp) / "download"
        response = fetch("release.json", file, args.edge_ip)
        verify_cache("release.json", response)
        release = json.loads(file.read_text())
        entries = release["files"]
        if args.platform:
            entries = [entry for entry in entries if entry["path"].startswith("node/adc-") and
                       "-" + args.platform + "-" in entry["path"]]
            if not entries:
                raise RuntimeError("Requested platform is not published: " + args.platform)
        if not entries:
            raise RuntimeError("Release contains no public files")
        sample = next((entry for entry in entries
                       if IMMUTABLE.search(entry["path"]) and entry["bytes"] >= 65536), None)
        expected_range = None
        for entry in entries:
            timings = fetch(entry["path"], file, args.edge_ip)
            if timings["http_code"] != 200:
                raise RuntimeError("Expected a complete HTTP 200 response: " + entry["path"])
            verify_cache(entry["path"], timings)
            data = file.read_bytes()
            if len(data) != entry["bytes"] or hashlib.sha256(data).hexdigest() != entry["sha256"]:
                raise RuntimeError("CDN integrity mismatch: " + entry["path"])
            if entry is sample:
                expected_range = data[:65536]
            result = {"path": entry["path"], "bytes": len(data), "sha256": entry["sha256"],
                      "seconds": timings["time_total"], "ttfb": timings["time_starttransfer"],
                      "bytesPerSecond": timings["speed_download"], "remoteIp": timings["remote_ip"],
                      "cacheControl": timings["headers"]["cache-control"]}
            results.append(result)
            print(json.dumps(result), flush=True)
        range_result = "not applicable: no package of at least 65536 bytes"
        if sample:
            ranged = fetch(sample["path"], file, args.edge_ip, ["Range: bytes=0-65535"])
            verify_cache(sample["path"], ranged)
            if (ranged["http_code"] != 206 or file.read_bytes() != expected_range or
                    ranged["headers"].get("content-range") != f"bytes 0-65535/{sample['bytes']}"):
                raise RuntimeError("CDN Range offset, total size or content validation failed")
            range_result = "206 / correct offsets, total and 65536 verified bytes"
    outcome = {"sourceCommit": release["commit"], "ciRun": release["ciRun"],
               "verifiedFiles": results, "range": range_result}
    if args.output:
        args.output.write_text(json.dumps(outcome, indent=2) + "\n")
    print(json.dumps({"verifiedFiles": len(results), "range": outcome["range"]}))


if __name__ == "__main__":
    main()
