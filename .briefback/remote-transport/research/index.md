# Remote transport research

Task: CLO-745. Research at `b33944f7a111297dae8d08109f6d4ab86db8aa18`, including integrated CLO-744. No live app or data, full suite, code edits or commit. Existing unrelated untracked security notes were present.

The isolated Electron fixture reproduced foreground contention: 1403 ms unscheduled versus 2 ms using the integrated metadata scheduler, one synthetic loopback sample. It does not establish remote or populated-chat performance. The backend main client disables connection reuse; worker WebSocket admission shares 32 slots between Git and machine operations. The backend relay has durable request receipts and transcript acknowledgment, unlike ephemeral Git traffic. Renderer stream retention and resync have ordering and truncation constraints relevant to caching.

- [Transport paths and implementation boundaries](transport.md)
- [Backend relay and worker boundaries](relay.md)
- [History, event feed and isolated baseline](history-and-baseline.md)

Important sources: `apps/desktop/src/renderer/daemon/httpTransport.ts`, `requestScheduler.ts`, `apps/desktop/src/renderer/stores/StreamStore.ts`, `apps/desktop/src/main/backends/client.ts`, `apps/daemon/src/backend/server.ts`, `worker/worker.ts` and `chats.ts`.

Open: representative populated histories, SSH and backend end-to-end timings, HTTP negotiation, queue occupancy, loss/reconnect, multiple connections and p50/p95. The isolated fixture measures only one controlled contention scenario; no production latency target follows from it. Repeat affected measurements after further changes.
