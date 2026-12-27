# Selection compatibility probe

The relay fixture uses 16 px text in an absolutely positioned element. At x=220 or x=250 the pointer has left that element; trusted reports show the body. Installed headless Chromium selects `Drop here`, from an earlier absolutely positioned DOM sibling, when the drag ends there. The exact HTML reproduces this under raw CDP at 800 × 600, without Auto resizing or screencast. Removing the fixture script does not change it.

Keeping the gesture inside the text (22,250 → 80,250 → 160,250) produces `Select this text with `. The original 20 px feasibility fixture also selects correctly at x=250 because its text extends to that point. No production selection workaround is needed or applied.

The disposable `selection-compatibility.mjs` preserves both cases. Run:

```sh
docker run --rm --name clo1026-pointer-selection-evidence --security-opt seccomp=unconfined --shm-size=512m -v "$PWD/.briefback/clo-281-browser-automation/research/hosted-pointer-fixture/selection-compatibility.mjs:/probe.mjs:ro" clo1015-chromium-bun:latest node /probe.mjs
```

Exit 0. Exact HTML: `Drop here`; no script: `Drop here`; 20 px: `Select this text with mous`; slider user-select removed: `Drop hereSlider`; endpoint within text: `Select this text with `. A separate original-feasibility-HTML comparison also passed at 650 × 601 with active screencast and default 800 × 600. All owned probe containers were removed; no live app or devices were used.
