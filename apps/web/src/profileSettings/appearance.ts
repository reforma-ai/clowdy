export type Appearance = 'system' | 'light' | 'dark';
const key = 'clowdy-appearance';
export function readAppearance(): Appearance {
    try {
        const value = localStorage.getItem(key);
        return value === 'dark' || value === 'light' ? value : 'system';
    } catch {
        return 'system';
    }
}
export function applyAppearance(value = readAppearance()) {
    document.documentElement.dataset.theme =
        value === 'system' ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : value;
}
export function setAppearance(value: Appearance) {
    localStorage.setItem(key, value);
    applyAppearance(value);
}
export function watchAppearance() {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => applyAppearance();
    apply();
    media.addEventListener('change', apply);
    window.addEventListener('storage', apply);
    return () => {
        media.removeEventListener('change', apply);
        window.removeEventListener('storage', apply);
    };
}
