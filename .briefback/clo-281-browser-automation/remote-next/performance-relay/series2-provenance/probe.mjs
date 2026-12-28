// CLO-1025 in-page probe, evaluated in the hidden Electron client after the fixture has mounted.
// Click-to-visible: performance.now() before the synthetic click on the image, until a rAF sample of the
// indicator block (in the displayed frame) shows the expected colour. Same clock for both ends (renderer).
export async function probe({clicks, burstClicks, seed, legacy}) {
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
    const dispatch = () => {
        const el = img();
        const r = el.getBoundingClientRect();
        el.dispatchEvent(new MouseEvent('click', {bubbles: true, button: 0, clientX: r.left + r.width * 0.1, clientY: r.top + r.height * 0.1}));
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
        dispatches.push({k, t: t0});
        dispatch();
        const hit = await waitFor(() => firstAfter(expected, t0), 5000);
        out.push({k, latencyMs: hit ? hit.t - t0 : null});
        await wait(300 + Math.floor(rng() * 400));
    }
    // Burst: no waiting between clicks; the final visible state must match the parity of the total.
    const burstStart = performance.now();
    let lastDispatch = 0;
    for (let j = 1; j <= burstClicks; j++) {
        lastDispatch = performance.now();
        dispatches.push({k: clicks + j, t: lastDispatch});
        dispatch();
        await wait(60);
    }
    const total = clicks + burstClicks;
    const want = total % 2 ? 'blue' : 'red';
    const burstHit = await waitFor(() => firstAfter(want, lastDispatch), 5000);
    await wait(400);
    running = false;
    const end = {wall: Date.now(), perf: performance.now()};
    const within = r => r.at >= phase.perf && r.at <= end.perf;
    const recs = v.records.filter(within);
    const count = kind => recs.filter(r => r[kind] !== undefined).length;
    const crops = [...new Set(recs.filter(r => r.frame !== undefined && r.crop).map(r => `${r.crop.width}x${r.crop.height}`))];
    const el = img();
    const natural = el ? `${el.naturalWidth}x${el.naturalHeight}` : null;
    const rel = t => Math.round((t - phase.perf) * 10) / 10;
    const timeline = recs.filter(r => r.at !== undefined).map(r => [r.control !== undefined ? 'control:' + r.control : r.ack !== undefined ? 'ack:' + r.ack : r.frame !== undefined ? 'frame:' + r.frame : r.http !== undefined ? 'http:' + r.http : 'other', rel(r.at)]);
    const dispatchTimes = dispatches.map(d => [d.k, rel(d.t)]);
    return 'CLO1025 ' + JSON.stringify({
        page: v.page,
        phase: {wallStart: phase.wall, wallEnd: end.wall, durationMs: end.perf - phase.perf, burstStartMs: burstStart - phase.perf},
        clicks: out,
        burst: {clicks: burstClicks, finalLatencyMs: burstHit ? burstHit.t - lastDispatch : null, finalState: want},
        delivered: count('frame'),
        acks: count('ack'),
        controls: count('control'),
        httpRequests: count('http'),
        presented: presented - presentedStart,
        rafTicks: ticks - ticksStart,
        cropSizes: crops,
        imageNatural: natural,
        dispatchTimes,
        timeline,
    });
}
