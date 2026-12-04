# Continuous invocation output

This candidate adds a generic output relay. ADC transports opaque tool output; it does not parse model responses or own Zioon's plugin lifecycle.

An MCP tool opts in with `_meta: { "adc/output": 1 }`. The Connector advertises `outputStreaming: true`, and forwards JSON `notifications/progress` messages into an invocation output publisher. Existing tools and their receipt API are unchanged.

Consumers first check authenticated `GET /api/v1/output/protocol` (`{"version":1}`), submit one normal invocation, then read authenticated `GET /api/v1/invocations/:invocationId/output?after=-1`. The response is SSE. Output frames contain `type`, `epoch`, `sequence` and opaque `payload`. The final `type: result` frame contains the existing durable invocation result and receipt.

An interrupted reader reconnects with its last consumed sequence and epoch. It only reattaches to the existing invocation. A sequence gap, changed epoch, expired buffer or mismatched retransmission fails explicitly. The client must reconcile the same invocation using the normal result API; it must not issue a replacement execution.

The Connector opens a separate signed WebSocket at `/api/v1/nodes/:nodeId/invocations/:invocationId/output`. Its first message binds `dispatchId` and `leaseToken`; subsequent messages carry `sequence` and `payload`. The relay acknowledges accepted frames. The Connector keeps unacknowledged frames and retransmits them after reconnecting. Output must be acknowledged before publishing a successful execution receipt.

Publication requires the original device proof, current device key, active dispatch lease, account/actor/grant/tool authorization and original root. Reads require a live credential, the original account and grant, current tool and root permissions. Root identity is pinned at admission. Authentication and root/tool policy are checked while streaming. Revocation closes the stream; it never grants permission to start cleanup work under another credential.

Buffers are bounded: each payload is at most 64 KiB, each invocation retains at most 1 MiB, the process retains at most 16 MiB across at most 128 relay entries. Connector output is capped at 1 MiB, with a 64-frame in-flight window and a 256 KiB socket high-water mark. Writes honor HTTP backpressure; a reader stalled for five seconds fails explicitly. Inactive buffers expire after five minutes. They are not a durable output database: a server restart can invalidate an output cursor, while execution receipts remain authoritative.

The initial deployment requires the control plane before Connectors because older strict capability schemas do not accept `outputStreaming`. Zioon selects this channel only when both the control plane and the exact authorized device capability support it. Older installations continue to use their existing paging API. Do not send the new capability to an older control plane.

The control plane currently relays output within one process. Multiple replicas need invocation affinity or a shared bounded output broker before using this candidate in that topology. No production deployment is included.
