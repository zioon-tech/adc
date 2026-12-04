# Human Workspace candidate

Source foundation: five Workspace core files selectively imported from
`2e5ae23dbbadb276f5b5e1f232c55ce54c30f5f9`. The owner-only experimental
routes and pipe default were not imported.

Workspace is disabled by default. Enable `ADC_WORKSPACE_ENABLED=1` on the
control plane and configure exact `ADC_WORKSPACE_ORIGINS`. The PostgreSQL
metadata migration is additive. One router holds a database advisory lease.
A second active router is rejected; this version does not support horizontal
session routing. Losing the lease shuts down the router.

## Human authorization

Use an existing user-bound OAuth connection with `adc:workspace`. Configured
first-party clients can open the owner's personal directories directly using
the existing ADC grant. They do not require another terminal permission toggle.
Other delegated clients use the explicit owner-consent flow:

1. `POST /api/v1/workspace/consents` with explicit `nodeId`, `rootId`,
   `mode`, `terminal`, and `ttlSeconds` (60–3600).
2. Open the returned `consentUrl`. The personal device owner signs in and
   approves or denies the exact request. A tools credential cannot approve.
3. `POST /api/v1/workspace/sessions` with only `consentId` exchanges an
   approved request once. Returns a short-lived ticket and session binding.
4. Connect `/api/v1/workspace/connect` using subprotocols
   `adc.workspace.v1` and `adc.ticket.<ticket>`. No OAuth token enters the
   browser terminal URL, query string, or tool arguments.
5. `POST /api/v1/workspace/sessions/:id/ticket` rotates the ticket for an
   existing, authorized and unexpired session after a browser reload.
   `DELETE /api/v1/workspace/sessions/:id` revokes the session.

Session metadata and ticket hashes persist in PostgreSQL. Device/root
revision, root permissions, OAuth binding generation, identity and Node
boot generation are checked before traffic is forwarded. Revocation is
also reconciled every two seconds to stop idle sessions. Initial human
Workspace rollout supports personal devices; shared/team human sessions
are explicitly denied. Shared Zioon documents still execute with the
initiator's personal ADC connection.

## Real terminal backend

`adc-node workspace on` enables Workspace after an explicit Node restart.
The native PTY helper and its pinned native dependency ship inside the ADC
installation. No Python, local-tools, loopback HTTP service, Zioon Runtime,
or application Provider is required. Each terminal gets a dedicated helper
process; an addon crash cannot directly terminate the Node daemon.

The helper uses node-pty (POSIX PTY on macOS/Linux, ConPTY on Windows). The
installation includes the target-specific binary; builds fail if it is
missing. Native platform verification remains a release gate.
Detach keeps the terminal until session expiry; attach
replays up to 512 KiB / 1024 frames and reports `outputGap` explicitly.
Client requests rejected during disconnect are never automatically replayed.
Node/backend exit does not create a replacement shell under an old ID.

The old candidate `localToolsOrigin` field remains readable for migration,
but it is never contacted. Running `workspace on` removes it. The old
`--local-tools-origin` and `--ssh-roots-file` options return a migration
message. Managed SSH requests fail explicitly: connect an ADC Node on the
remote machine to get consistent terminal, file and directory identity.
No proxy-local directory is misrepresented as a remote root.

## Capacity and files

Router: 256 sessions, 1 MiB socket backlog, 32 client / 64 Node queued
frames. Node: 16 sessions / 16 terminals, 32 queued requests per session.
Terminal input frames are limited to 64 KiB. Helper IPC input backlog is
bounded to 256 KiB; the helper pauses PTY output at 256 KiB of pending IPC
output and resumes below 128 KiB. Session close stops its PTYs.

File reads use 256 KiB chunks; the SDK defaults to a 16 MiB total read
budget. Single-frame atomic writes support `ifMatch` or `createOnly`.
Nodes advertise optional `maxFileUploadBytes` for staged uploads:
`file.upload.begin`, `file.upload.chunk` with an exact offset,
`file.upload.commit`, and `file.upload.abort`. The SDK `writeBlob` slices
a Blob without loading it all into memory; large `writeBytes` uses the same
route. Uploads require an original version or `createOnly`, are scoped to
one session and commit only after all bytes arrive. The final commit
rechecks authorization, parent and file versions, preserves permissions,
and streams into an atomic temporary file. A lost commit response is not
automatically replayed.

Uploads cap at 64 MiB each, four concurrent uploads / 128 MiB per runtime,
and expire after five minutes. Session close/revocation removes staging;
a bounded sweep also removes staging orphaned by a crashed Node. A
disconnected client cannot continue under another session. Older Nodes
without the upload feature keep their original single-chunk limit.
Concurrent writes within Node serialize by canonical path.
Listings cap directory scanning at 10000 entries and page at most 500.
Protected paths and escaping symlinks remain subject to Node policy.
Transfers beyond these bounds use the tool/transfer plane.

## Evidence

The native-terminal integration suite exercises a real PTY helper without
Zioon or local-tools, including UTF-8, child-process teardown and failure
isolation. The formal transport test runs ADC Node and control plane over
WebSockets and HTTP. It checks a scoped file-write receipt, binary file IO,
stale writes, PTY TTY detection, resize, Ctrl+C, detach/attach, control-plane
restart and OAuth revocation. Authentication in that transport test is an
injected fixture; it does not replace live OAuth sign-in testing.

PostgreSQL tests verify persistent metadata, single router exclusivity,
lease release and exactly-one concurrent consent exchange. Installed SDK
tests import `@adc/client/workspace` from its actual archive and bundle it
for the browser. Linux, Windows and real SSH are separate platform gates;
macOS evidence is not reported as verification of those platforms.
