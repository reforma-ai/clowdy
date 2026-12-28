/** The ids of the screenshots `withFixtureBrowser` gives its browser calls: `getToolImage` draws these, and fails for any other. */
export const FIXTURE_SHOT_PREFIX = 'browser-shot';

/** The ids of generated images `withFixtureImages` gives its image cards and outputs. */
export const FIXTURE_GEN_PREFIX = 'fixture-gen';

const WIDTH = 1280;
const HEIGHT = 800;

/** A screenshot of a made-up page (or a generated illustration for `fixture-gen`), as a PNG: its colour follows the id. */
export function fixtureScreenshot(id: string): Promise<Blob> {
    const hue = [...id].reduce((sum, char) => sum + char.charCodeAt(0) * 37, 0) % 360;
    const isGenerated = id.startsWith(FIXTURE_GEN_PREFIX);
    const width = isGenerated ? 640 : WIDTH;
    const height = isGenerated ? 640 : HEIGHT;
    const canvas = document.createElement('canvas');

    canvas.width = width;
    canvas.height = height;

    const context = canvas.getContext('2d');

    if (!context) return Promise.reject(new Error('Image not found'));

    if (isGenerated) {
        const fill = context.createLinearGradient(0, 0, width, height);
        fill.addColorStop(0, `hsl(${hue} 58% 58%)`);
        fill.addColorStop(1, `hsl(${(hue + 40) % 360} 68% 82%)`);
        context.fillStyle = fill;
        context.fillRect(0, 0, width, height);
        context.fillStyle = 'rgba(255, 255, 255, 0.28)';
        context.beginPath();
        context.arc(width * 0.36, height * 0.38, 130, 0, Math.PI * 2);
        context.fill();
        context.fillStyle = 'rgba(27, 28, 29, 0.22)';
        context.fillRect(96, height * 0.62, width - 192, 128);
        context.fillStyle = 'rgba(255, 255, 255, 0.9)';
        context.fillRect(140, height * 0.68, 220, 26);
        context.fillStyle = 'rgba(255, 255, 255, 0.65)';
        context.fillRect(140, height * 0.75, 310, 18);
    } else {
        const fill = context.createLinearGradient(0, 0, width, height);

        fill.addColorStop(0, `hsl(${hue} 70% 62%)`);
        fill.addColorStop(1, `hsl(${(hue + 50) % 360} 80% 86%)`);
        context.fillStyle = fill;
        context.fillRect(0, 0, width, height);
        context.fillStyle = '#16181d';
        context.fillRect(0, 0, width, 88);
        context.fillStyle = 'rgba(255, 255, 255, 0.95)';
        context.fillRect(96, 200, 520, 44);
        context.fillRect(96, 290, 380, 24);
        context.fillStyle = 'rgba(255, 255, 255, 0.7)';
        context.fillRect(96, 336, 760, 24);
        context.fillStyle = 'rgba(22, 24, 29, 0.85)';
        context.fillRect(96, 440, 190, 56);
    }

    return new Promise((resolve, reject) =>
        canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error('Image not found'))), 'image/png')
    );
}
