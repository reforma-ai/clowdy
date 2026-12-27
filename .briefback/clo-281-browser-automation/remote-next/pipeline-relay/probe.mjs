// CLO-1025 accounting probe, evaluated in the hidden Electron client after the fixture has mounted.
// Each input k gets a unique position x_k = 0.10 + 0.05*(k-1), y = 0.10 (fractions of the displayed image), so the
// panel's control and the page's trusted event can be matched to k by position. Input mode:
//   click   - synthetic click on the image (the shipped path at this revision: onClick -> send({action:'click'})).
//   pointer - pointerdown then pointerup on the image (CLO-1026 path; not present at 7b2073702, see README).
// Visible: a rAF sample of the indicator block (blue/red) with the same clock as the dispatch (performance.now()).
// Settle: a fixed deadline lastDispatch + settleMs, not parity and not a tail heuristic.
export async function probe({clicks, burstClicks, seed, legacy, input = 'click', settleMs = 4000}) {
    const v = window.__real;
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const img = () => v.element.querySelector(legacy ? 'img[src^="data:image/jpeg"]' : 'img[src^="blob:"]');
    const address = () => v.element.querySelector('input');
    const a = address();
    a.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(a, v.page);
    a.dispatchEvent(new Event('input', {bubbles: true}));
    await wait(50);
    a.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true}));
    const sized = () => (legacy ? (img()?.getBoundingClientRect().width ?? 0) >= 640 : v.records.filter(r => r.frame !== undefined).at(-1)?.crop?.width === 650);
    const openDeadline = performance.now() + 15000;
    while (!(img() && sized())) {
        if (performance.now() > openDeadline) throw new Error('no sized frame');
        await wait(50);
    }
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d', {willReadFrequently: true});
    const colour = el => {
        if (!el || !el.complete || !el.naturalWidth) return null;
        ctx.clearRect(0, 0, 1, 1);
        ctx.drawImage(el, Math.floor(el.naturalWidth * 0.1), Math.floor(el.naturalHeight * 0.1), 1, 1, 0, 0, 1, 1);
        const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
        if (b > 150 && r < 120) return 'blue';
        if (r > 150 && b < 120) return 'red';
        return 'other';
    };
    const transitions = [];
    let last = null;
    let presented = 0;
    let lastSrc = null;
    let ticks = 0;
    let running = true;
    const tick = () => {
        ticks++;
        const el = img();
        if (el && el.src !== lastSrc) {
            lastSrc = el.src;
            presented++;
        }
        const c = colour(el);
        if (c && c !== last) {
            last = c;
            transitions.push({c, t: performance.now()});
        }
        if (running) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    const waitFor = async (pred, ms) => {
        const end = performance.now() + ms;
        while (performance.now() < end) {
            const hit = pred();
            if (hit) return hit;
            await wait(5);
        }
        return null;
    };
    const firstAfter = (c, t0) => transitions.find(x => x.c === c && x.t > t0);
    if (!(await waitFor(() => transitions.some(x => x.c === 'red'), 5000))) throw new Error('initial colour not red');
    await wait(300);
    const capability = () => {
        const open = v.records.filter(r => r.openKeyboard !== undefined).at(-1);
        return {keyboard: open?.openKeyboard ?? null, pointer: open?.openPointer ?? null};
    };
    const cap = capability();
    const xOf = k => 0.1 + 0.05 * (k - 1);
    const yOf = 0.1;
    const dispatch = k => {
        const el = img();
        const r = el.getBoundingClientRect();
        const clientX = r.left + r.width * xOf(k);
        const clientY = r.top + r.height * yOf;
        if (input === 'pointer') {
            const base = {bubbles: true, cancelable: true, clientX, clientY, pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0};
            el.dispatchEvent(new PointerEvent('pointerdown', {...base, buttons: 1}));
            el.dispatchEvent(new PointerEvent('pointerup', {...base, buttons: 0}));
        } else {
            el.dispatchEvent(new MouseEvent('click', {bubbles: true, button: 0, clientX, clientY}));
        }
    };
    let s = seed >>> 0;
    const rng = () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const phase = {wall: Date.now(), perf: performance.now()};
    const presentedStart = presented;
    const ticksStart = ticks;
    const out = [];
    const dispatches = [];
    for (let k = 1; k <= clicks; k++) {
        const expected = k % 2 ? 'blue' : 'red';
        const t0 = performance.now();
        dispatches.push({k, x: xOf(k), t: t0, phase: 'sequential'});
        dispatch(k);
        const hit = await waitFor(() => firstAfter(expected, t0), 5000);
        out.push({k, latencyMs: hit ? hit.t - t0 : null});
        await wait(300 + Math.floor(rng() * 400));
    }
    // Burst: five inputs at 60 ms spacing, no waiting between them (k = clicks+1 .. clicks+burstClicks).
    const burstStart = performance.now();
    let lastDispatch = 0;
    for (let j = 1; j <= burstClicks; j++) {
        const k = clicks + j;
        lastDispatch = performance.now();
        dispatches.push({k, x: xOf(k), t: lastDispatch, phase: 'burst'});
        dispatch(k);
        await wait(60);
    }
    const total = clicks + burstClicks;
    const want = total % 2 ? 'blue' : 'red';
    const burstHit = await waitFor(() => firstAfter(want, lastDispatch), Math.max(0, lastDispatch + settleMs - performance.now()));
    // Fixed settle window: everything that happens before lastDispatch + settleMs is recorded, then the probe stops.
    const deadline = lastDispatch + settleMs;
    await wait(Math.max(0, deadline - performance.now()));
    running = false;
    const end = {wall: Date.now(), perf: performance.now()};
    const within = r => r.at >= phase.perf && r.at <= end.perf;
    const recs = v.records.filter(within);
    const count = kind => recs.filter(r => r[kind] !== undefined).length;
    const crops = [...new Set(recs.filter(r => r.frame !== undefined && r.crop).map(r => `${r.crop.width}x${r.crop.height}`))];
    const el = img();
    const natural = el ? `${el.naturalWidth}x${el.naturalHeight}` : null;
    const rel = t => Math.round((t - phase.perf) * 10) / 10;
    const dispatchTimes = dispatches.map(d => [d.k, rel(d.t), d.phase]);
    const timeline = recs.filter(r => r.at !== undefined).map(r => ({
        t: rel(r.at),
        kind: r.sendId !== undefined ? 'control-send' : r.resultId !== undefined ? 'control-result' : r.ackSeq !== undefined ? 'ack' : r.httpSend ? 'http-send' : r.httpResult ? 'http-result' : r.frame !== undefined ? 'frame' : r.openKeyboard !== undefined ? 'open' : 'other',
        ...r,
    }));
    return 'CLO1025 ' + JSON.stringify({
        page: v.page,
        input,
        settleMs,
        capability: cap,
        phase: {wallStart: phase.wall, wallEnd: end.wall, durationMs: end.perf - phase.perf, burstStartMs: rel(burstStart), lastDispatchMs: rel(lastDispatch), deadlineMs: rel(deadline)},
        clicks: out,
        burst: {clicks: burstClicks, finalLatencyMs: burstHit ? burstHit.t - lastDispatch : null, finalState: want},
        delivered: count('frame'),
        acks: count('ackSeq'),
        controls: recs.filter(r => r.sendId !== undefined).length,
        httpRequests: count('http'),
        presented: presented - presentedStart,
        rafTicks: ticks - ticksStart,
        cropSizes: crops,
        imageNatural: natural,
        dispatchTimes,
        transitions: transitions.map(x => ({c: x.c, t: rel(x.t)})),
        timeline,
    });
}
