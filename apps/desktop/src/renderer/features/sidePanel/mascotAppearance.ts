import { useSyncExternalStore } from 'react';

export const shapes = {
    Triangle: 'M50 11 Q54 11 58 18 L90 74 Q95 84 84 84 H16 Q5 84 10 74 L42 18 Q46 11 50 11Z',
    Circle: 'M50 10a40 40 0 1 1 0 80 40 40 0 1 1 0-80',
    'Tilted square': 'M27 8 L85 20 Q92 22 90 29 L80 86 Q78 93 71 91 L14 80 Q7 78 9 71 L19 15 Q20 8 27 8Z',
    Star: 'M50 8 Q54 8 58 20 L63 29 Q66 33 71 32 L82 31 Q94 31 89 42 L84 50 Q82 54 85 60 L90 70 Q94 80 82 80 L72 79 Q66 79 63 85 L58 92 Q50 100 44 90 L38 82 Q35 78 29 79 L19 80 Q7 79 12 68 L16 59 Q19 54 16 49 L11 40 Q6 30 18 31 L29 32 Q34 33 37 27 L43 16 Q46 8 50 8Z',
    Flower: 'M50 13 C60 2 72 10 72 22 C85 18 92 30 84 40 C96 47 94 60 82 64 C87 78 75 86 64 80 C58 94 43 94 37 81 C25 87 13 78 18 65 C5 60 5 46 17 40 C10 30 17 18 29 22 C30 10 42 3 50 13Z',
} as const;
export const colors = {
    Default: '',
    'Bright primary': 'light-dark(var(--color-primary-400), var(--color-primary-300))',
    'Muted accent': 'light-dark(var(--color-accent-300), var(--color-accent-200))',
    'Bright accent': 'light-dark(var(--color-accent-400), var(--color-accent-300))',
    'Muted green': 'light-dark(var(--color-success-300), var(--color-success-200))',
    'Bright green': 'light-dark(var(--color-success-400), var(--color-success-300))',
    Blue: '#76baff',
    Pink: '#ff78b4',
    Tomato: '#ff6347',
} as const;
type Shape = keyof typeof shapes;
type Color = keyof typeof colors;
const defaultShape: Shape = 'Tilted square';
const defaultColor: Color = 'Bright primary';
const legacyColors: Record<string, Color> = {
    Orange: 'Bright primary',
    Yellow: 'Bright primary',
    Mint: 'Muted green',
    Purple: 'Muted accent',
};
const key = 'clowdy:mascot-appearance';
const fallback = JSON.stringify({ shape: defaultShape, color: defaultColor });
const event = 'clowdy:mascot-appearance-change';
function snapshot() {
    return localStorage.getItem(key) ?? fallback;
}
function subscribe(callback: () => void) {
    window.addEventListener(event, callback);
    window.addEventListener('storage', callback);
    return () => {
        window.removeEventListener(event, callback);
        window.removeEventListener('storage', callback);
    };
}
export function useMascotAppearance() {
    const value = useSyncExternalStore(subscribe, snapshot, () => fallback);
    try {
        const parsed = JSON.parse(value);
        return {
            shape: (parsed.shape === 'Cloud'
                ? 'Flower'
                : parsed.shape === 'Square' || parsed.shape === 'Diamond'
                  ? 'Tilted square'
                  : Object.hasOwn(shapes, parsed.shape)
                    ? parsed.shape
                    : defaultShape) as Shape,
            color: (typeof parsed.color === 'string' && Object.hasOwn(colors, parsed.color)
                ? parsed.color
                : typeof parsed.color === 'string' && Object.hasOwn(legacyColors, parsed.color)
                  ? legacyColors[parsed.color]
                  : defaultColor) as Color,
        };
    } catch {
        return { shape: defaultShape, color: defaultColor };
    }
}
export function setMascotAppearance(value: Partial<{ shape: Shape; color: Color }>) {
    let current = {};
    try {
        current = JSON.parse(snapshot());
    } catch {}
    localStorage.setItem(key, JSON.stringify({ ...current, ...value }));
    window.dispatchEvent(new Event(event));
}
