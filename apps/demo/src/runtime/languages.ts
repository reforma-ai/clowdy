import { baseLocale, getLocale, setLocale } from '@clowdy/i18n';
import * as registry from '@clowdy/i18n/registry';
import { autorun } from 'mobx';

type Messages = Record<string, (inputs: unknown) => string>;

declare global {
    /** Every message of the build asks here first, and is in English without an answer (`plugins/lightMessages.ts`). */
    var clowdyDemoTranslate:
        | ((name: string, inputs: unknown, options?: { locale?: string }) => string | undefined)
        | undefined;
}

/** The languages that are loaded besides English. */
const loaded: Record<string, Messages> = {};

// It reads the language each time, so what is on show follows it.
globalThis.clowdyDemoTranslate = (name, inputs, options) => loaded[options?.locale ?? getLocale()]?.[name]?.(inputs);

const loading = new Map<string, Promise<void>>();

async function load(locale: string): Promise<void> {
    const address = new URL(`messages/${locale}.js`, document.baseURI).href;
    const module = (await import(/* @vite-ignore */ address)) as { default: (tools: typeof registry) => Messages };

    loaded[locale] = module.default(registry);
}

/** Loads the language that is on, now and when the visitor changes it in Settings. The build puts every language but English into a file of its own. */
export async function followLanguage(): Promise<void> {
    // The dev server has the messages as they are.
    if (import.meta.env.DEV) return;

    autorun(() => {
        const locale = getLocale();
        if (locale === baseLocale || loading.has(locale)) return;

        loading.set(
            locale,
            load(locale).then(
                async () => {
                    if (getLocale() !== locale) return;

                    // What is on show asked for its messages before they were here. React has to see both changes, or it finds the language it had.
                    setLocale(baseLocale);
                    await new Promise(resolve => setTimeout(resolve, 50));
                    if (getLocale() === baseLocale) setLocale(locale);
                },
                // It stays in English, and the next choice tries again.
                () => void loading.delete(locale)
            )
        );
    });

    await loading.get(getLocale());
}
