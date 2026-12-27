# Probe findings (CLO-1026)

Research only; no shipped/shared/prior fixture files touched. Final baseline command exited0 on HeadlessChrome156.0.8078.159. New probe.mjs/results.json/partial.json/scene.png only. Screenshot inspected. Own named --rm container/profile removed, no live app/devices/Docker1/2.

Reproduce from repository root:

```sh
docker run --name clo1026-pointer-probe --pull never --rm --init --network none --cap-drop ALL --cap-add SYS_CHROOT --security-opt no-new-privileges --security-opt seccomp=/tmp/clo1013-scratch/seccomp/playwright-seccomp.json --shm-size 256m -e SKIP_INTERCEPT=1 --mount type=bind,src="$PWD/.briefback/clo-281-browser-automation/research/hosted-pointer-fixture",dst=/evidence clo1015-chromium-bun node /evidence/probe.mjs
```

Native HTML draggable transferred fixture-card through trusted dragstart/dragover/drop/dragend using raw mouse events. No interception required on this installed build. The first shorter sequence had dragEnter but no dragOver in target before release and failed; extra target moves made trusted drop succeed. Coalescing must preserve final move/target-over progression before up.

JS pointer-capture slider reached350. Mouse selection produced Select this text with mous. Hover changed CSS to yellow. Right button generated contextmenu; clickCount2 generated dblclick. Wheel deltaX120/deltaY160 produced scrollLeft120/scrollTop160.

## Cancellation is not side-effect free

- cancelDragging alone does not cancel arbitrary JS pointer handlers. Later buttons0 movement changed active slider180→300
- On unchanged document, release clears active state, but sends observable pointerup AND click even clickCount0. Releasing at(-1,-1) still delivers both to pointer-captured slider. There is no proven click-free generic mouse cancel here
- After committed navigation, cancelDragging only plus buttons0 movement delivered no pointerup and did not mutate replacement slider. Fresh explicit gesture then worked(value220)
- Blind same-session release after committed navigation delivered pointerup into replacement DOM: original session identity alone is insufficient; document generation matters
- Separate-target replacement then cleanup original session delivered zero events to new target

Experimental interception also succeeded in an earlier full run: setInterceptDrags,true→dragIntercepted data→dispatchDragEvent enter/over/drop. It is extra state, not needed for baseline. Native HTML drag cancellation prevented drop in one earlier full run, but awaiting cancelDragging before release stalled2500ms. Issuing release before awaiting cancellation succeeded once; later runs still stalled cancel or dispatchMouseEvent after toggling interception/native cancellation. Therefore cancellation acknowledgement is NOT proven reliable. SKIP_INTERCEPT=1 avoids that exploratory block in final stable baseline; results.json intentionally does not claim its cases. Parent tool execution record contains initial all-case successes and later failure output. Production cleanup must bypass blocked gesture input queue, be bounded/nonfatal to unrelated requests, and have a safe tab-retirement fallback when original pressed state cannot be retired confidently.

An initial wheel assertion used window.scroll instead of element reference; fixture corrected before successful runs. No performance measurements. No installed historical browser/worker matrix, slow relay, physical viewer loss or generic application rollback guarantee. Viewer loss is modeled by original-session cleanup; actual browser document replacement is real.

Docs checked before APIs: Context7 resolved /chromedevtools/devtools-protocol and queried mouse/drag/cancel definitions; official https://raw.githubusercontent.com/ChromeDevTools/devtools-protocol/master/pdl/domains/Input.pdl accessed2026-12-27. Mouse events accept CSS viewport coordinates/buttons/clickCount/wheelXY; interception/dispatchDragEvent are experimental. No new dependencies. File/touch gestures excluded.
