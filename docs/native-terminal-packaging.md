# Native terminal distribution

ADC owns the generic terminal backend. `node-pty` runs in a child helper, loaded
only when a user opens a terminal. The package includes the helper JavaScript,
the node-pty runtime, its platform binary and license notices. No runtime
`npm install`, Python setup or application-specific service is needed.

The dependency is pinned in the lockfile. Native files contribute to the build
ID and final archive checksum. macOS `spawn-helper` is explicitly executable:
the upstream 1.1.0 tarball contains mode 0644, which otherwise causes
`posix_spawnp failed`. Source installations apply the same fix in postinstall.

Build a package on its native platform:

```
pnpm build:node -- --targets darwin-arm64
pnpm build:node -- --targets linux-x64
```

The published dependency contains macOS and Windows prebuilds. Linux runs its
normal node-gyp install on the build host and packages `build/Release`. The
user's installed ADC never compiles native code. Linux builds need the build
host's C++/Python toolchain; the target still only needs the ADC archive.

For assembling multiple platforms in one release, set `ADC_PTY_NATIVE_DIR` to a
directory of previously verified native builds. Each `<platform>-<arch>`
subdirectory contains its runtime binaries and `metadata.json`:

```
{"package":"node-pty","version":"1.1.0","target":"linux-x64"}
```

Only `.node`, `.dll`, `.exe`, and `spawn-helper` are copied. Missing targets or
inconsistent metadata fail the build instead of shipping a terminal that
silently falls back to another service. The release pipeline must collect the
native builds before invoking a combined all-target package build.

Platform validation is separate from archive creation. The macOS test suite
checks the real PTY and installed ADC OAuth/Workspace flow. Windows ConPTY and
Linux native tests must pass on their own operating systems before release.
An archive built on macOS is not Windows/Linux runtime verification.
