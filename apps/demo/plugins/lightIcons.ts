/* The file icons that the demo can show. The whole theme is 1,200 icons, and its table of names alone is a tenth of the first download. */

import { readFile } from 'node:fs/promises';

import type { Plugin } from 'vite';

/** `scenario/icons.test.ts` checks that every file of the scenario finds its icon here. */
export const FILE_ICONS: readonly string[] = [
    'file',
    'folder',
    'folder-open',
    'bun',
    'console',
    'css',
    'database',
    'docker',
    'git',
    'go',
    'html',
    'image',
    'java',
    'javascript',
    'json',
    'license',
    'lock',
    'log',
    'markdown',
    'nodejs',
    'npm',
    'pdf',
    'php',
    'python',
    'react',
    'react_ts',
    'readme',
    'ruby',
    'rust',
    'sass',
    'settings',
    'svg',
    'swift',
    'table',
    'test-js',
    'test-jsx',
    'test-ts',
    'toml',
    'tsconfig',
    'typescript',
    'typescript-def',
    'video',
    'vite',
    'vue',
    'xml',
    'yaml',
    'zip',
    ...[
        'api',
        'app',
        'audio',
        'admin',
        'cart',
        'components',
        'config',
        'css',
        'database',
        'dist',
        'docs',
        'git',
        'github',
        'home',
        'images',
        'mobile',
        'node',
        'packages',
        'public',
        'resource',
        'scripts',
        'secure',
        'server',
        'src',
        'test',
        'views',
    ].flatMap(name => [`folder-${name}`, `folder-${name}-open`]),
];

type Associations = Record<string, string>;

const MAPS = ['fileExtensions', 'fileNames', 'folderNames', 'folderNamesExpanded', 'languageIds'] as const;

type Theme = Partial<Record<(typeof MAPS)[number], Associations>>;
type Manifest = Theme & { iconDefinitions: Record<string, { iconPath: string }>; light?: Theme };

const only = (record: object, isKept: (key: string, value: unknown) => boolean) =>
    Object.fromEntries(Object.entries(record).filter(([key, value]) => isKept(key, value)));

/** The theme with these icons alone. A name that had another icon gets the plain file or folder. */
export function lightManifest(manifest: Manifest, icons: readonly string[]) {
    // An icon has another drawing for the light theme under its own name.
    const kept = new Set(icons.flatMap(name => [name, `${name}_light`]));
    const theme = (source: Theme) =>
        Object.fromEntries(MAPS.map(map => [map, only(source[map] ?? {}, (_key, icon) => kept.has(icon as string))]));

    return {
        ...theme(manifest),
        light: theme(manifest.light ?? {}),
        iconDefinitions: only(manifest.iconDefinitions, name => kept.has(name)) as Manifest['iconDefinitions'],
        file: 'file',
        folder: 'folder',
        folderExpanded: 'folder-open',
    };
}

export function lightIcons(): Plugin {
    let hasManifest = false;
    let hasDrawings = false;

    return {
        name: 'clowdy-demo:light-icons',
        enforce: 'pre',
        apply: 'build',
        async load(id) {
            if (!id.replace(/\?.*$/, '').endsWith('/material-icon-theme/dist/material-icons.json')) return;

            hasManifest = true;

            return JSON.stringify(lightManifest(JSON.parse(await readFile(id, 'utf8')), FILE_ICONS));
        },
        async transform(code, id) {
            if (!id.endsWith('/components/src/FileIcon/fileIconTheme.ts')) return;

            const manifest = await this.resolve('material-icon-theme/dist/material-icons.json', id);
            const light = lightManifest(JSON.parse(await readFile(manifest!.id, 'utf8')), FILE_ICONS);
            const files = Object.values(light.iconDefinitions).map(({ iconPath }) =>
                iconPath
                    .split('/')
                    .at(-1)!
                    .replace(/\.svg$/, '')
            );
            const all = 'material-icon-theme/icons/*.svg';

            hasDrawings = code.includes(all);

            return { code: code.replace(all, `material-icon-theme/icons/{${files.join(',')}}.svg`), map: null };
        },
        buildEnd(error) {
            // The whole theme would come back into the first download without a word.
            if (!error && !(hasManifest && hasDrawings))
                this.error('The file icons are not imported the way this plugin expects');
        },
    };
}
