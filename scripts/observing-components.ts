import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import observingComponentsPlugin from 'babel-plugin-observing-components';

interface ObservingPluginState {
    filename?: string;
    opts?: Record<string, unknown>;
}

type ProgramHook = (this: unknown, path: unknown, state: ObservingPluginState) => void;

type ProgramVisitor =
    | ProgramHook
    | {
          enter?: ProgramHook;
          exit?: ProgramHook;
      };

interface RawBabelPlugin {
    name?: string;
    visitor?: Record<string, unknown> & { Program?: ProgramVisitor };
}

function normalizePath(value: string): string {
    const clean = value.split('?', 1)[0] ?? value;
    let normalized = clean.replaceAll('\\', '/');
    if (normalized.length > 1 && !/^[A-Za-z]:\/$/.test(normalized)) {
        normalized = normalized.replace(/\/+$/, '');
    }
    if (/^[A-Za-z]:(?:\/|$)/.test(normalized)) {
        normalized = normalized[0]!.toLowerCase() + normalized.slice(1);
    }
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function resolveRealFile(filename: string): string {
    const clean = filename.split('?', 1)[0] ?? filename;
    try {
        return realpathSync(clean);
    } catch {
        return clean;
    }
}

function isInsideRoot(filename: string, root: string): boolean {
    const prefix = root.endsWith('/') ? root : `${root}/`;
    return filename === root || filename.startsWith(prefix);
}

/**
 * Wraps `babel-plugin-observing-components` so shared workspace packages outside `process.cwd()`
 * (such as `packages/app/src`) still receive MobX `observer(...)` transforms without wrapping
 * `node_modules` dependencies or unrelated workspace packages.
 */
export function observingComponents({
    importPath = 'mobx-react-lite',
    roots,
}: {
    importPath?: string;
    roots: readonly string[];
}): [RawBabelPlugin, Record<string, unknown>] {
    const [rawPlugin, rawOptions] = observingComponentsPlugin({ importPath }) as unknown as [
        RawBabelPlugin,
        Record<string, unknown>,
    ];
    const rootSet = new Set<string>();
    for (const root of roots) {
        const resolved = resolve(root);
        rootSet.add(normalizePath(resolved));
        try {
            rootSet.add(normalizePath(realpathSync(resolved)));
        } catch {
            // Keep the unresolved root when it does not exist on disk yet.
        }
    }
    const normalizedRoots = [...rootSet];
    const visitorProgram = rawPlugin.visitor?.Program;
    const enterHook = typeof visitorProgram === 'function' ? visitorProgram : visitorProgram?.enter;
    const exitHook = typeof visitorProgram === 'object' && visitorProgram !== null ? visitorProgram.exit : undefined;

    const forwardState = (state: ObservingPluginState): ObservingPluginState | undefined => {
        const rawFilename = state.filename || (typeof state.opts?.filename === 'string' ? state.opts.filename : '');
        if (!rawFilename) return undefined;

        let normalized = normalizePath(rawFilename);
        let matchedRoot = normalizedRoots.find(root => isInsideRoot(normalized, root));
        if (!matchedRoot) {
            normalized = normalizePath(resolveRealFile(rawFilename));
            matchedRoot = normalizedRoots.find(root => isInsideRoot(normalized, root));
        }
        if (!matchedRoot) return undefined;

        const relative = normalized.slice(matchedRoot.length);
        if (relative.split('/').includes('node_modules')) return undefined;

        // `babel-plugin-observing-components` checks `filename.startsWith(process.cwd())`,
        // so preserve native path separators (`\` on Windows) in the synthetic filename.
        const syntheticFilename = join(process.cwd(), '__observed__.tsx');
        return Object.assign(Object.create(Object.getPrototypeOf(state) as object | null), state, {
            filename: syntheticFilename,
            opts: {
                ...rawOptions,
                ...state.opts,
                filename: syntheticFilename,
            },
        }) as ObservingPluginState;
    };

    const programVisitor: ProgramVisitor | undefined =
        enterHook || exitHook
            ? {
                  ...(enterHook
                      ? {
                            enter(this: unknown, programPath: unknown, state: ObservingPluginState) {
                                const forwarded = forwardState(state);
                                if (!forwarded) return;
                                enterHook.call(this, programPath, forwarded);
                            },
                        }
                      : {}),
                  ...(exitHook
                      ? {
                            exit(this: unknown, programPath: unknown, state: ObservingPluginState) {
                                const forwarded = forwardState(state);
                                if (!forwarded) return;
                                exitHook.call(this, programPath, forwarded);
                            },
                        }
                      : {}),
              }
            : undefined;

    return [
        {
            ...rawPlugin,
            visitor: {
                ...rawPlugin.visitor,
                ...(programVisitor ? { Program: programVisitor } : {}),
            },
        },
        rawOptions,
    ];
}
