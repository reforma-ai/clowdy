/*
 * Parts of the app that nobody sees before opening them, loaded when they open. The app has them in its main chunk, where a desktop reads them from the disk.
 * The site's first screen would download them.
 */

import { resolve } from 'node:path';

import type { Plugin } from 'vite';

const PREFIX = '\0clowdy-demo:lazy:';
const packages = resolve(import.meta.dirname, '../../../packages');

/** The modules that hold one component each, by its name. */
const COMPONENTS: Record<string, string> = {
    'app/src/features/settings/SettingsWindow.tsx': 'SettingsWindow',
    // The terminal comes with it.
    'app/src/features/settings/providers/OperationDialog.tsx': 'OperationDialog',
    // The Markdown editor.
    'app/src/features/tasks/MarkdownPlate.tsx': 'MarkdownPlate',
};
const EDITOR_SEARCH = 'file-manager/src/react/editor/editorSearch.ts';

const LAZY_PART = resolve(import.meta.dirname, '../src/runtime/lazyPart.tsx');

const component = (file: string, name: string) => `
import { lazyPart } from ${JSON.stringify(LAZY_PART)};

export const ${name} = lazyPart(() => import(${JSON.stringify(file)}).then(module => ({ default: module.${name} })));
`;

/** The search of the code editor. Without an editor on show there is nothing to search, and with one its code is loaded already. */
const editorSearch = (file: string) => `
export function searchInEditor(command, from = document.activeElement) {
    if (!from?.closest('.cm-editor')) return false;

    void import(${JSON.stringify(file)}).then(module => module.searchInEditor(command, from));

    return true;
}
`;

export function lazyParts(): Plugin {
    const parts = new Map([
        ...Object.entries(COMPONENTS).map(
            ([path, name]) => [resolve(packages, path), (file: string) => component(file, name)] as const
        ),
        [resolve(packages, EDITOR_SEARCH), editorSearch] as const,
    ]);
    const found = new Set<string>();

    return {
        name: 'clowdy-demo:lazy-parts',
        enforce: 'pre',
        apply: 'build',
        async resolveId(source, importer, options) {
            if (importer === undefined || importer.startsWith(PREFIX)) return;
            if (!/(SettingsWindow|OperationDialog|MarkdownPlate|editor-search)$/.test(source)) return;

            const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
            if (!resolved || !parts.has(resolved.id)) return;

            found.add(resolved.id);

            return PREFIX + resolved.id;
        },
        load(id) {
            if (!id.startsWith(PREFIX)) return;

            const file = id.slice(PREFIX.length);

            return parts.get(file)!(file);
        },
        buildEnd(error) {
            const lost = [...parts.keys()].filter(file => !found.has(file));

            // A part that moved would come back into the first download without a word.
            if (!error && lost.length > 0) this.error(`Nothing imports ${lost.join(', ')} any more`);
        },
    };
}
