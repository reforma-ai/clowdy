# New-chat provider selection

The composer currently uses a fixed new-chat provider when it is available, then the last manually selected provider on this client. It already remembers one model per provider and uses the provider default when that model has disappeared. Main chat drafts and Ask both use the composer. Existing or partially sent chats carry their own choice.

`apps/daemon/src/runs/threads.ts` calculates delegation weights from the tightest applicable quota, its usage percentage, and the fraction of the window left. Thread delegation samples those weights from its configured pool. The new-chat default can use the same calculation to select the highest weight on the chosen device without a delegation pool.

The screenshots give Codex about 0.945, Antigravity about 0.936, and Claude about 0.629 when evaluated against the existing 80% reduction and 100% stop thresholds. Antigravity's weekly window decides its score in this example.

Feature task: CLO-1372. See the [plan](../plan.md).
