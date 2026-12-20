export const DOT_FIELD = {
    grid: {
        minGamePitch: 38,
        maxGamePitch: 64,
        widthCells: 12,
        heightCells: 14,
        gameToDotPitch: 3,
        dotRadiusRatio: 0.11,
        fillStaggerRatio: 0.75,
    },
    figures: {
        maxScale: 3.2,
        minGapRatio: 0.3,
    },
    /** Offsets from the element edge: negative inside, zero at the edge, positive outside. */
    noise: {
        broadScaleCells: 8,
        detailScaleCells: 3,
        broadWeight: 0.7,
        detailWeight: 0.3,
        broadSpeedX: 0.12,
        broadSpeedY: -0.09,
        detailSpeedX: -0.13,
        detailSpeedY: 0.11,
        threshold: 0.4,
        contrast: 6,
    },
    /** A field that fades its own edges: dots and figures shrink and thin out over `fadePx`. */
    edge: {
        fadePx: 20,
        dotScale: 0.4,
    },
    /** Figures under the cursor grow toward full size, less so farther out, and linger after it moves on. */
    pointer: {
        radiusCells: 6,
        /**
         * Noise varies the reach by up to `variance` of the radius, so the grown patch is an irregular blob.
         * The noise is fixed to the field and drifts at `speed`, so the blob changes as the cursor moves and over time.
         */
        shape: { scaleCells: 3, variance: 0.7, speed: 0.2 },
        /** Share of full size a cell gains per second under the cursor, so a quick pass barely shows. */
        growthPerSecond: 0.3,
        /** A grown cell holds at its peak for `holdMs`, varied per cell by `spread` (0–1), then fades over `fadeOutMs`. */
        linger: { holdMs: 1200, spread: 0.5, fadeOutMs: 700 },
    },
    frameIntervalMs: 33,
    timeScale: 1,
} as const;

export function unitSmoothstep(progress: number) {
    const clamped = Math.max(0, Math.min(1, progress));

    return clamped * clamped * (3 - 2 * clamped);
}

/** 0 at the field's own edge, 1 once `fadePx` inside it. */
export function edgeStrength(x: number, y: number, width: number, height: number) {
    return unitSmoothstep(Math.min(x, y, width - x, height - y) / DOT_FIELD.edge.fadePx);
}

/** How long this cell keeps its figure after the cursor stops growing it. Stable per cell, so pieces differ. */
export function pointerHoldMs(column: number, row: number) {
    const { holdMs, spread } = DOT_FIELD.pointer.linger;
    let value = Math.imul(column, 374761393) + Math.imul(row, 668265263);

    value = Math.imul(value ^ (value >>> 13), 1274126177);

    const random = ((value ^ (value >>> 16)) >>> 0) / 4294967296;

    return holdMs * (1 - spread + 2 * spread * random);
}

/** 1 at the cursor, easing to 0 at the reach. */
export function pointerStrength(distancePx: number, reachPx: number) {
    return unitSmoothstep(1 - distancePx / reachPx);
}

/** How far the cursor reaches toward this spot of the field, in px. */
export function pointerReach(x: number, y: number, pitch: number, time = 0, origin = { x: 0, y: 0 }) {
    const { radiusCells, shape } = DOT_FIELD.pointer;
    const u = (x + origin.x) / (pitch * shape.scaleCells);
    const v = (y + origin.y) / (pitch * shape.scaleCells);
    const drift = time * shape.speed;
    // Two layers drifting apart, so the outline morphs instead of sliding.
    const wave = 0.6 * noise(u + drift, v - drift) + 0.4 * noise(2 * u - drift, 2 * v + drift);

    return pitch * radiusCells * (1 + shape.variance * (2 * wave - 1));
}

export function gameGridLayout(width: number, height: number, previous?: { columns: number; rows: number }) {
    const { minGamePitch, maxGamePitch, widthCells, heightCells } = DOT_FIELD.grid;
    const initialPitch = Math.max(
        minGamePitch,
        Math.min(maxGamePitch, Math.min(width / widthCells, height / heightCells))
    );
    const columns = previous?.columns ?? Math.max(3, Math.ceil(width / initialPitch) + 3);
    const rows = previous?.rows ?? Math.max(3, Math.ceil(height / initialPitch) + 1);

    return {
        columns,
        rows,
        pitch: Math.max(minGamePitch, width / (columns - 3), height / (rows - 1)),
    };
}

export function dotFieldPitch(width: number, height: number) {
    return gameGridLayout(width, height).pitch / DOT_FIELD.grid.gameToDotPitch;
}

export function dotFieldRadius(pitch: number) {
    return pitch * DOT_FIELD.grid.dotRadiusRatio;
}

function noise(x: number, y: number) {
    const column = Math.floor(x);
    const row = Math.floor(y);
    const fade = (value: number) => value * value * (3 - 2 * value);
    const fractionX = fade(x - column);
    const fractionY = fade(y - row);
    const hash = (offsetX: number, offsetY: number) => {
        let value = Math.imul(column + offsetX, 374761393) + Math.imul(row + offsetY, 668265263);

        value = Math.imul(value ^ (value >>> 13), 1274126177);

        return ((value ^ (value >>> 16)) >>> 0) / 4294967295;
    };
    const top = hash(0, 0) * (1 - fractionX) + hash(1, 0) * fractionX;
    const bottom = hash(0, 1) * (1 - fractionX) + hash(1, 1) * fractionX;

    return top * (1 - fractionY) + bottom * fractionY;
}

/** A point in the noise field. A fresh one makes the same grid look different. */
export function dotFieldOrigin() {
    return { x: Math.random() * 10000, y: Math.random() * 10000 };
}

/** Shared noise map for dot reveals and the animated figure field. */
export function dotFieldNoise(x: number, y: number, pitch: number, time = 0, origin = { x: 0, y: 0 }) {
    const field = DOT_FIELD.noise;
    const broad = noise(
        (x + origin.x) / (pitch * field.broadScaleCells) + time * field.broadSpeedX,
        (y + origin.y) / (pitch * field.broadScaleCells) + time * field.broadSpeedY
    );
    const detail = noise(
        (x + origin.x) / (pitch * field.detailScaleCells) + time * field.detailSpeedX,
        (y + origin.y) / (pitch * field.detailScaleCells) + time * field.detailSpeedY
    );
    return broad * field.broadWeight + detail * field.detailWeight;
}

/** A time-varying field controlling the figures above the fixed dot grid. */
export function dotFieldModulation(
    x: number,
    y: number,
    pitch: number,
    time = 0,
    contrast: number = DOT_FIELD.noise.contrast,
    origin = { x: 0, y: 0 }
) {
    const wave = dotFieldNoise(x, y, pitch, time, origin);

    return Math.max(0, Math.min(1, (wave - DOT_FIELD.noise.threshold) * contrast));
}
