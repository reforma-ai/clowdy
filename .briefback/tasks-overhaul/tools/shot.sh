#!/bin/zsh
# usage: shot.sh <name> <width> <height> <js-after-open> [extra url params]
name=$1; w=$2; h=$3; js=$4; extra=$5
cd "${REPO:?set REPO to the checkout root}/apps/desktop"
bun scripts/screenshot.ts --url "http://127.0.0.1:${PORT:-5317}/?fixtures=static${extra}" --out ${SHOTS:-/tmp/clowdy-shots}/$name.png --width $w --height $h \
  --eval '(() => { const r = window.__clowdy.root; const id = r.selectedProjectId; window.__ui = r.ui.forProject(id); window.__ps = r.projectState(id); window.__ui.openSidePanelTab("tasks"); })()' \
  --eval "(async () => { await new Promise(r => setTimeout(r, 800)); ${js}; })()" --delay ${DELAY:-1500} 2>&1 | grep -v 'MobX' | tail -3
sips -Z ${SCALE:-1440} ${SHOTS:-/tmp/clowdy-shots}/$name.png --out ${SHOTS:-/tmp/clowdy-shots}/$name-s.png >/dev/null
