/*
 * Imported before anything of the app: its stores read storage while their modules load.
 *
 * The demo keeps its storage in memory, so it starts the same each time and never reads or changes what the site, or an app on the same origin, has saved.
 */
class MemoryStorage implements Storage {
    readonly #values = new Map<string, string>();

    get length(): number {
        return this.#values.size;
    }

    clear(): void {
        this.#values.clear();
    }

    getItem(key: string): string | null {
        return this.#values.get(key) ?? null;
    }

    key(index: number): string | null {
        return [...this.#values.keys()][index] ?? null;
    }

    removeItem(key: string): void {
        this.#values.delete(key);
    }

    setItem(key: string, value: string): void {
        this.#values.set(key, String(value));
    }
}

for (const name of ['localStorage', 'sessionStorage'] as const)
    Object.defineProperty(window, name, { configurable: true, value: new MemoryStorage() });

const params = new URLSearchParams(location.search);
const theme = params.get('theme');

if (theme === 'light' || theme === 'dark') localStorage.setItem('clowdy:theme', theme);

localStorage.setItem('clowdy:locale', params.get('lang') ?? 'en');
// The star card and the first-run offers are for a person who uses the app.
localStorage.setItem('clowdy:star-card-dismissed', 'true');
