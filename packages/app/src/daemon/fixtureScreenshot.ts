/** The ids of the screenshots `withFixtureBrowser` gives its browser calls: `getToolImage` draws these, and fails for any other. */
export const FIXTURE_SHOT_PREFIX = 'browser-shot';

const WIDTH = 1280;
const HEIGHT = 800;

/** A screenshot of a made-up page, as a PNG: its colour follows the id, so each call shows a different page. */
export function fixtureScreenshot(id: string): Promise<Blob> {
    const hue = [...id].reduce((sum, char) => sum + char.charCodeAt(0) * 37, 0) % 360;
    const canvas = document.createElement('canvas');

    canvas.width = WIDTH;
    canvas.height = HEIGHT;

    const context = canvas.getContext('2d');

    if (!context) return Promise.reject(new Error('Image not found'));

    const fill = context.createLinearGradient(0, 0, WIDTH, HEIGHT);

    fill.addColorStop(0, `hsl(${hue} 70% 62%)`);
    fill.addColorStop(1, `hsl(${(hue + 50) % 360} 80% 86%)`);
    context.fillStyle = fill;
    context.fillRect(0, 0, WIDTH, HEIGHT);
    context.fillStyle = '#16181d';
    context.fillRect(0, 0, WIDTH, 88);
    context.fillStyle = 'rgba(255, 255, 255, 0.95)';
    context.fillRect(96, 200, 520, 44);
    context.fillRect(96, 290, 380, 24);
    context.fillStyle = 'rgba(255, 255, 255, 0.7)';
    context.fillRect(96, 336, 760, 24);
    context.fillStyle = 'rgba(22, 24, 29, 0.85)';
    context.fillRect(96, 440, 190, 56);

    return new Promise((resolve, reject) =>
        canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error('Image not found'))), 'image/png')
    );
}
