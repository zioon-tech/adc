import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch

import cloud
import publish


class ReleaseSafety(unittest.TestCase):
    def make_archive(self, folder, name="node/manifest.json", link=False):
        path = Path(folder) / "release.tgz"
        with tarfile.open(path, "w:gz") as tar:
            entry = tarfile.TarInfo(name)
            entry.size = 2
            if link:
                entry.type = tarfile.SYMTYPE
                entry.linkname = "/etc/passwd"
            tar.addfile(entry, io.BytesIO(b"{}") if not link else None)
        manifest = {"schema": 1, "product": "adc", "repository": publish.REPOSITORY,
                    "component": "client-tools", "ciRun": "123", "commit": "a" * 40,
                    "archiveBytes": path.stat().st_size,
                    "archiveSha256": publish.sha(path.read_bytes())}
        return path, manifest

    def test_rejects_wrong_commit_before_reading_public_files(self):
        with tempfile.TemporaryDirectory() as folder:
            archive, manifest = self.make_archive(folder)
            with self.assertRaisesRegex(RuntimeError, "provenance"):
                publish.extract(archive, manifest, "client-tools", "123", "b" * 40)

    def test_rejects_corrupt_archive(self):
        with tempfile.TemporaryDirectory() as folder:
            archive, manifest = self.make_archive(folder)
            archive.write_bytes(archive.read_bytes() + b"changed")
            with self.assertRaisesRegex(RuntimeError, "integrity"):
                publish.extract(archive, manifest, "client-tools", "123", "a" * 40)

    def test_rejects_path_traversal(self):
        with tempfile.TemporaryDirectory() as folder:
            archive, manifest = self.make_archive(folder, "../node/manifest.json")
            with self.assertRaisesRegex(RuntimeError, "Unsafe"):
                publish.extract(archive, manifest, "client-tools", "123", "a" * 40)

    def test_rejects_public_symlink(self):
        with tempfile.TemporaryDirectory() as folder:
            archive, manifest = self.make_archive(folder, link=True)
            with self.assertRaisesRegex(RuntimeError, "Unexpected"):
                publish.extract(archive, manifest, "client-tools", "123", "a" * 40)

    def test_rejects_unexpected_public_file(self):
        with tempfile.TemporaryDirectory() as folder:
            archive, manifest = self.make_archive(folder, "node/.env")
            with self.assertRaisesRegex(RuntimeError, "Unexpected"):
                publish.extract(archive, manifest, "client-tools", "123", "a" * 40)

    def test_immutable_collision_never_overwrites(self):
        def fake_oss(bucket, key, auth, method="GET", data=None, headers=None):
            if method == "PUT":
                self.assertEqual(headers["x-oss-forbid-overwrite"], "true")
                raise cloud.CloudError(409, "FileAlreadyExists")
            return b"different", {"Cache-Control": "public, max-age=31536000, immutable"}, 200
        with patch.object(publish, "oss", fake_oss):
            with self.assertRaisesRegex(RuntimeError, "mismatch"):
                publish.put("node/pinned.tgz", b"qualified", {}, True, {"ciRun": "123", "commit": "a"})

    def test_non_main_cannot_request_oidc(self):
        with patch.dict("os.environ", {"GITHUB_REF": "refs/heads/feature"}, clear=True):
            with self.assertRaisesRegex(RuntimeError, "restricted to main"):
                cloud.credentials()

    def test_only_immutable_packages_receive_long_cache(self):
        self.assertTrue(publish.IMMUTABLE.search("sdk/adc-client-0.2.5-fbac6c590c7ef0b8.tgz"))
        for path in ["android/preview.apk", "skills/agent-device-cloud.zip",
                     "node/install.sh", "node/manifest-v2.json"]:
            self.assertIsNone(publish.IMMUTABLE.search(path))


if __name__ == "__main__":
    unittest.main()
