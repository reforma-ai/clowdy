/**
 * Electron entry that draws the glyph masks of the macOS menu bar activity badge and writes them to
 * `src/main/nativeActivitySprites.ts`: Onest digits, the Clowdy mark and the draft pen, each as an 8-bit alpha mask at
 * 1x and 2x. Every mask is a column as tall as the badge with its content centred, so the main process lays them out
 * by x alone. Run from `apps/desktop` after changing a size or a shape:
 *
 *   ../../node_modules/.bin/electron scripts/native-activity-sprites-main.cjs
 *
 * No window is shown and no single-instance lock is taken, so it runs next to a running Clowdy.
 */
const { app, BrowserWindow } = require('electron');
const { readFileSync, writeFileSync, mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');

const desktop = path.resolve(__dirname, '..');
const repo = path.resolve(desktop, '../..');
const output = path.join(desktop, 'src/main/nativeActivitySprites.ts');
const font = readFileSync(path.join(repo, 'packages/styles/src/assets/fonts/Onest/Onest-Latin.woff2')).toString(
    'base64'
);
const logo = readFileSync(path.join(repo, 'assets/icon-light.svg'), 'utf8');
const pen = readFileSync(path.join(repo, 'packages/icons/src/14/edit-pen.svg'), 'utf8');
const paths = svg => [...svg.matchAll(/<path d="([^"]+)"/g)].map(match => match[1]);
// The first path of the app icon is its rounded square; the mark is the C and the diamond.
const [, markC, markDiamond] = paths(logo);
const [penPath] = paths(pen);

/** Sizes in points. Columns are as tall as the tallest badge; shorter ones crop them around the middle. */
const spec = {
    height: 24,
    digitSize: 13,
    digitWeight: 600,
    markHeight: 13,
    penSize: 13,
    scales: [1, 2],
};

/** Runs in the page: returns `{ name: { scale: { width, alpha } } }` with alpha as base64. */
async function draw(spec, font, markC, markDiamond, penPath) {
    const face = new FontFace('Onest', `url(data:font/woff2;base64,${font})`, { weight: '100 900' });
    await face.load();
    document.fonts.add(face);

    const result = {};
    const mask = (name, scale, widthPt, paint) => {
        const canvas = document.createElement('canvas');
        canvas.width = widthPt * scale;
        canvas.height = spec.height * scale;
        const context = canvas.getContext('2d');
        context.scale(scale, scale);
        context.fillStyle = '#fff';
        paint(context);
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
        const alpha = new Uint8Array(canvas.width * canvas.height);
        for (let index = 0; index < alpha.length; index++) alpha[index] = pixels[index * 4 + 3];
        let binary = '';
        for (const byte of alpha) binary += String.fromCharCode(byte);
        (result[name] ??= {})[scale] = { width: canvas.width, alpha: btoa(binary) };
    };

    const fontSpec = `${spec.digitWeight} ${spec.digitSize}px Onest`;
    const probe = document.createElement('canvas').getContext('2d');
    probe.font = fontSpec;
    const digits = '0123456789+';
    const advance = Math.ceil(Math.max(...[...digits].map(digit => probe.measureText(digit).width)));
    const ascent = probe.measureText('0').actualBoundingBoxAscent;

    for (const scale of spec.scales) {
        // A whole device pixel under the digits keeps their baseline sharp.
        const baseline = Math.round(((spec.height + ascent) / 2) * scale) / scale;
        for (const digit of digits)
            mask(digit === '+' ? 'plus' : digit, scale, advance, context => {
                context.font = fontSpec;
                context.textAlign = 'center';
                context.fillText(digit, advance / 2, baseline);
            });

        // The mark's own box in the 1024 icon: x 221.867..754.347, y 235.52..788.48.
        const markScale = spec.markHeight / (788.48 - 235.52);
        const markWidth = Math.ceil((754.347 - 221.867) * markScale);
        const markPaint = d => context => {
            context.translate((markWidth - (754.347 - 221.867) * markScale) / 2, (spec.height - spec.markHeight) / 2);
            context.scale(markScale, markScale);
            context.translate(-221.867, -235.52);
            context.fill(new Path2D(d));
        };
        mask('markC', scale, markWidth, markPaint(markC));
        mask('markDiamond', scale, markWidth, markPaint(markDiamond));

        // The pen's ink spans x 1..13, y 1..12 of its 14 grid.
        const penScale = spec.penSize / 14;
        const penWidth = Math.ceil(12 * penScale);
        mask('pen', scale, penWidth, context => {
            context.translate((penWidth - 12 * penScale) / 2, (spec.height - 11 * penScale) / 2);
            context.scale(penScale, penScale);
            context.translate(-1, -1);
            context.fill(new Path2D(penPath));
        });
    }
    return result;
}

app.setPath('userData', mkdtempSync(path.join(tmpdir(), 'clowdy-sprites-')));
if (process.platform === 'darwin') app.dock?.hide();

app.whenReady().then(async () => {
    try {
        const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
        await window.loadURL('about:blank');
        const sprites = await window.webContents.executeJavaScript(
            `(${draw.toString()})(${[spec, font, markC, markDiamond, penPath].map(value => JSON.stringify(value)).join(', ')})`
        );
        const body = Object.entries(sprites)
            .map(
                ([name, scales]) =>
                    `    ${name}: {\n${Object.entries(scales)
                        .map(
                            ([scale, { width, alpha }]) =>
                                `        ${scale}: {\n            width: ${width},\n            alpha: '${alpha}',\n        },`
                        )
                        .join('\n')}\n    },`
            )
            .join('\n');
        writeFileSync(
            output,
            `/** Generated by \`scripts/native-activity-sprites-main.cjs\`: 8-bit alpha masks, ${spec.height}pt tall columns at 1x and 2x.
 * Digits are Onest ${spec.digitWeight} at ${spec.digitSize}pt (OFL, packages/styles), the mark is the C and diamond of assets/icon-light.svg and the
 * pen is the 14px EditPen icon. Do not edit by hand. */
export const BADGE_HEIGHT = ${spec.height};
export const BADGE_SPRITES = {
${body}
} as const satisfies Record<string, Record<1 | 2, { width: number; alpha: string }>>;
`
        );
        console.log(`Wrote ${output}`);
        app.exit(0);
    } catch (error) {
        console.error(error);
        app.exit(1);
    }
});
