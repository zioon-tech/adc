import { chmod, lstat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

// node-pty 1.1.0 publishes its macOS spawn-helper with mode 0644.
// Fix this at installation time, not on each interactive terminal request.
if (process.platform === "darwin") {
  const require = createRequire(new URL("../apps/node/package.json", import.meta.url));
  const root = dirname(require.resolve("node-pty/package.json"));
  for (const directory of ["build/Release", `prebuilds/${process.platform}-${process.arch}`]) {
    const helper = join(root, directory, "spawn-helper");
    const info = await lstat(helper).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!info) continue;
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("Invalid native PTY spawn helper.");
    await chmod(helper, 0o755);
  }
}
