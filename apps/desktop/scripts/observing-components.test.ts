import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { observingComponents } from '../../../scripts/observing-components.ts';

const require = createRequire(import.meta.url);
const babel = require('@babel/core') as {
    transformSync: (
        code: string,
        options: {
            filename: string;
            babelrc: false;
            configFile: false;
            presets: unknown[];
            plugins: unknown[];
        }
    ) => { code?: string | null } | null;
};

const desktopRoot = resolve(import.meta.dirname, '..');
const monorepoRoot = resolve(desktopRoot, '../..');
const plugin = observingComponents({
    importPath: 'mobx-react-lite',
    roots: [resolve(desktopRoot, 'src/renderer'), resolve(monorepoRoot, 'packages/app/src')],
});

function transform(filename: string, code: string, customPlugin = plugin, isTSX = false): string {
    const result = babel.transformSync(code, {
        filename,
        babelrc: false,
        configFile: false,
        presets: [
            [
                '@babel/preset-typescript',
                {
                    onlyRemoveTypeImports: true,
                    allowDeclareFields: true,
                    ...(isTSX ? { isTSX: true, allExtensions: true } : {}),
                },
            ],
        ],
        plugins: [customPlugin],
    });
    return result?.code ?? '';
}

const sampleComponent = 'export function Screen() { return <div>hello</div>; }';

describe('observingComponents', () => {
    it('wraps components in configured app and packages/app/src roots', () => {
        const rendererOutput = transform(resolve(desktopRoot, 'src/renderer/main.tsx'), sampleComponent);
        expect(rendererOutput).toContain('import { observer } from "mobx-react-lite"');
        expect(rendererOutput).toContain('observer(function Screen');

        const sharedOutput = transform(
            resolve(monorepoRoot, 'packages/app/src/features/agents/Screen.tsx'),
            sampleComponent
        );
        expect(sharedOutput).toContain('import { observer } from "mobx-react-lite"');
        expect(sharedOutput).toContain('observer(function Screen');
    });

    it('wraps components with query strings and workspace symlinks', () => {
        const queryOutput = transform(
            `${resolve(monorepoRoot, 'packages/app/src/features/agents/Screen.tsx')}?t=12345&import`,
            sampleComponent,
            plugin,
            true
        );
        expect(queryOutput).toContain('observer(function Screen');

        const symlinked = resolve(monorepoRoot, 'node_modules/@clowdy/app/src/features/agents/Screen.tsx');
        const symlinkOutput = transform(symlinked, sampleComponent);
        expect(symlinkOutput).toContain('import { observer } from "mobx-react-lite"');
        expect(symlinkOutput).toContain('observer(function Screen');
    });

    it('wraps components under symlinked directories outside node_modules', () => {
        const sandbox = mkdtempSync(join(tmpdir(), 'observing-components-'));
        try {
            const realDir = join(sandbox, 'real');
            const linkedDir = join(sandbox, 'linked');
            const targetFile = join(realDir, 'Widget.tsx');
            mkdirSync(realDir);
            writeFileSync(targetFile, sampleComponent);
            symlinkSync(realDir, linkedDir, process.platform === 'win32' ? 'junction' : 'dir');

            const scopedPlugin = observingComponents({
                importPath: 'mobx-react-lite',
                roots: [realpathSync(realDir)],
            });

            const viaLink = transform(join(linkedDir, 'Widget.tsx'), sampleComponent, scopedPlugin);
            expect(viaLink).toContain('observer(function Screen');
        } finally {
            rmSync(sandbox, { recursive: true, force: true });
        }
    });

    it('ignores node_modules, nested node_modules, prefix-similar directories, and other packages', () => {
        const cases = [
            resolve(monorepoRoot, 'node_modules/some-lib/Widget.tsx'),
            resolve(monorepoRoot, 'packages/app/src/node_modules/nested-lib/Widget.tsx'),
            resolve(monorepoRoot, 'packages/app/src-extra/Widget.tsx'),
            resolve(monorepoRoot, 'packages/components/src/Button/Button.tsx'),
        ];

        for (const filename of cases) {
            const output = transform(filename, sampleComponent);
            expect(output).not.toContain('mobx-react-lite');
            expect(output).not.toContain('observer(');
        }
    });

    it('does not mutate Babel state or options across sequential transforms', () => {
        const freshPlugin = observingComponents({
            importPath: 'mobx-react-lite',
            roots: [resolve(desktopRoot, 'src/renderer'), resolve(monorepoRoot, 'packages/app/src')],
        });
        const [rawPlugin, rawOptions] = freshPlugin;
        const originalOptionsSnapshot = structuredClone(rawOptions);
        const filename = resolve(monorepoRoot, 'packages/app/src/features/agents/Screen.tsx');
        const state = {
            filename,
            opts: { ...rawOptions, filename },
        };

        const program = rawPlugin.visitor?.Program;
        expect(program).toBeDefined();
        if (typeof program === 'function') {
            program.call(state, { traverse() {}, unshiftContainer() {} }, state);
        } else {
            const enter = Array.isArray(program?.enter) ? program.enter[0] : program?.enter;
            enter?.call(state, { traverse() {}, unshiftContainer() {} }, state);
        }

        expect(state.filename).toBe(filename);
        expect(state.opts.filename).toBe(filename);
        expect(rawOptions).toEqual(originalOptionsSnapshot);

        // Excluded file before and after included files must leave plugin behavior intact.
        expect(transform(resolve(monorepoRoot, 'node_modules/some-lib/Widget.tsx'), sampleComponent)).not.toContain(
            'observer('
        );
        expect(transform(filename, sampleComponent)).toContain('observer(function Screen');
    });
});
