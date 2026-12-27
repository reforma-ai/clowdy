# CLO-1017 actual panel keyboard relay proof

Actual HostedBrowserPage + HttpTransport through disposable enrolled backend/worker and sandboxed Chromium156. Own container clo1017-keyboard-relay-disposable used existing clo1015-chromium-bun, SYS_CHROOT-only extra cap, no-new-privileges/Playwright seccomp/256m shm/read-only repo. Own relay5391/evidence5392 exposed on host loopback; page/icon origin remained container-loopback36137. Own Vite5389. No live app/device or Docker1/2 touched.

Final commands `bun .../keyboard-relay/shoot.mjs typing`, `absent`, `switch` each hidden Electron exit0 after author declared queue-order source stable. Logs and PNGs share mode names; all three screenshots inspected. Device-events.json contains readback without secrets.

Observed: explicit image click focuses/arms local textarea and trusted remote input. Fast Hello / 世 / 界 / 🙂 batches, Backspace then ! arrived FIFO; device value became Hello 世界!. Composition intermediate 未確定 was not sent; composition end committed 日本語 once. Simulated default paste-input path appended ` paste`. Final actual Chromium input value exactly `Hello 世界!日本語 paste`; all device input events trusted:true, asserted from evidence JSON. Address-focus input/Backspace sent no remote keyboard controls.

Absent marker masks only keyboard field in successful HTTP open reply: actual pointer/viewport stream still works, zero type/key messages, local textarea disabled and aria-disabled true, remote input empty. Actual second-project switch removes old image; old-textarea events send nothing. Return reattaches original session with no input replay. Actual HttpTransport invalidation removes frame and rejects old-textarea input. Favicon and Auto650x601 retained during typing.

Limits: DOM composition and paste-like events synthesized into actual product component; not OS IME candidate window or OS clipboard automation. Real network/worker/Chromium executed resulting operations. Sandbox lacks CJK fonts so screenshot has tofu; Unicode JSON readback is exact. No actual old-worker binary, physical credential rotation or throttled network. Missing-marker behavior models old runtime without changing request/body.

Earlier switch fixture behavior assertions passed but final summary read removed textarea.outerHTML and exited2; null-safe summary fixed, final rerun exit0. No product defect.

Cleanup: own named container stopped/auto-removed; own Vite command session stopped exit130; generated connection.json deleted. No production edits, commits or live changes. Parent owns final focused/types checks.
