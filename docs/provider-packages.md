# Managed MCP Provider packages (candidate)

ADC is application independent. File, command and native terminal capabilities work with zero Providers. A Provider is optional executable device code, installed by the device owner; it is not a sandbox or an application marketplace.

## Public owner CLI

```sh
adc-node mcp install ./provider.zip --sha256 <64-character digest>
adc-node mcp list
adc-node mcp versions example
adc-node mcp activate example --sha256 <previously prepared digest>
adc-node mcp rollback example
adc-node mcp remove example
```

Installation also accepts HTTPS without redirects, embedded credentials or URL fragments. Download limit: 64 MiB / 30 seconds. Every installation needs an expected SHA256 from a trusted source. Digests verify content, not publisher identity; package signing and remote application-triggered deployment are not implemented.

Existing `mcp add` supports arbitrary stdio/HTTP configurations. Managed packages currently support a Node entry point only, using the current ADC executable runtime, including after an ADC upgrade. They run without install scripts or a dependency resolver on the device. The publisher must include all runtime dependencies and their licenses.

## Package contract

A flat ZIP archive contains regular file entries (directory entries are unnecessary) and `provider.json`:

```json
{
  "formatVersion": 1,
  "adcApi": 1,
  "providerId": "example",
  "name": "Example Provider",
  "version": "1.0.0",
  "runtime": "node",
  "entry": "src/server.mjs",
  "args": ["--stdio"],
  "executionContext": "adc-v1",
  "files": {
    "src/server.mjs": { "sha256": "<digest>", "size": 1234 }
  }
}
```

`executionContext` is optional. `files` covers every file except the manifest. Paths must be relative, portable, unique regardless of case, and free of traversal. Optional `executable: true` sets owner execute permission. Limits: 10,000 entries, 192 MiB expanded, 2 MiB manifest. The runtime API contract is versioned separately from application releases.

`adc-v1` adds `_adcContext` after checking the invocation and current writable root. It includes account, actor, invocation, target, root and optional delegation; user-supplied context cannot override it. Applications can use this instead of maintaining a duplicate root manifest. The Provider remains responsible for its own application authorization and path validation.

## Lifecycle and isolation

Preparation verifies the ZIP digest and each file, writes a separate release directory, and probes MCP initialization/tool discovery before publishing configuration. Activation and rollback recheck installed files and rerun the probe. Preparation failures preserve active configuration. Releases stay available for manual rollback; removal unregisters the Provider while keeping its version cache and application data.

ADC reloads Providers independently without restarting Node or native terminals. Discovery runs outside the access-reload loop with a five-second deadline, a 512-tool/32-page bound, repeated-cursor detection and bounded cleanup. One failed Provider cannot delay root revocation, device polling, or discovery of another Provider. Failed discovery is retried on the regular refresh interval.

Switching a Provider cancels its current invocations and replaces its process. Other Providers and native tasks keep running. Application children must close when their parent Provider shuts down; applications own their internal leases and cleanup. A successful preflight cannot guarantee every future start: a failure after configuration activation is reported as unavailable and the owner can explicitly roll back.

Local macOS integration covers independent stdio processes, checksum/traversal rejection, modified installed files, unhealthy upgrades, version activation/rollback, hung initialization with responsive device polling, a live PTY during upgrade, and a self-contained Zioon package. Windows/Linux native validation remains outstanding.
