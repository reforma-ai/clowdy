import { useCompactScreen } from '@clowdy/lib/compactScreen';
import { remPixels } from '@clowdy/lib/css-units';
import { OPENDIL_RUNTIME_DIRECTORY } from '@clowdy/protocol/previewFrame';
import { DilRenderer } from '@snackbit/opendil';
import { useEffect, useState } from 'react';

import { onSystemBarThemeChange } from '../../theme';
import frameStyles from './widgetFrame.css?raw';

import type { DilRendererProps } from '@snackbit/opendil';
import type { ReactNode } from 'react';

export interface WidgetBlockProps {
    source: string;
    streaming: boolean;
    fallback: ReactNode;
}

/** OpenDIL's own tokens, each with the token of the app it follows. */
const themeTokens: Record<`--${string}`, `--${string}`> = {
    '--foreground': '--color-text',
    '--card': '--color-surface-float',
    '--card-foreground': '--color-text',
    '--popover': '--color-surface-float',
    '--popover-foreground': '--color-text',
    '--primary': '--color-contrast',
    '--primary-foreground': '--color-contrast-content',
    '--secondary': '--color-secondary-muted-light',
    '--secondary-foreground': '--color-secondary-muted-content',
    '--muted': '--color-secondary-muted-light',
    '--muted-foreground': '--color-secondary-muted-text',
    '--accent': '--color-secondary-muted',
    '--accent-foreground': '--color-secondary-muted-content',
    '--destructive': '--color-danger-text',
    '--border': '--color-secondary-muted-border',
    '--input': '--color-secondary-muted-border',
    '--ring': '--color-focus-ring',
    '--radius': '--radius-lg',
    '--dil-success': '--color-success-text',
    '--dil-success-surface': '--color-success-muted-light',
    '--dil-warning': '--color-warning-text',
    '--dil-warning-surface': '--color-warning-muted-light',
    '--dil-danger-surface': '--color-danger-muted-light',
    '--dil-font-size': '--text-md',
    '--dil-line-height': '--leading-lg',
    '--dil-item-gap': '--spacing-md',
    '--dil-table-font-size': '--text-md',
    '--dil-code-background': '--color-background',
    '--dil-code-font-size': '--text-xs',
    '--dil-code-line-height': '--leading-md',
    '--dil-code-padding': '--spacing-lg',
    // Neutral first, then hues whose neighbors stay apart for color-blind readers, on the light and the dark surface.
    '--chart-1': '--color-contrast',
    '--chart-2': '--color-secondary-600',
    '--chart-3': '--color-interactive',
    '--chart-4': '--color-warning-600',
    '--chart-5': '--color-accent-500',
    '--chart-6': '--color-success',
    '--chart-7': '--color-interactive-400',
    '--chart-8': '--color-danger-600',
};

/** Where the build puts the widget runtime: beside the page, also for a build that is not served from the root of its host. */
const RUNTIME_BASE_URL = `${import.meta.env.BASE_URL}${OPENDIL_RUNTIME_DIRECTORY}/`;

/** The tokens that the frame's stylesheet uses. */
const styleTokens = new Set([...frameStyles.matchAll(/var\((--[\w-]+)/g)].map(([, name]) => name));

const unavailableCodes = new Set([
    'frame-startup-failed',
    'parser-crashed',
    'runtime-crashed',
    'worker-blocked-policy',
    'wasm-blocked',
]);

/** The frame has a root size of its own, so lengths go in px: on a phone they are larger, as in the app around it. */
function readTokens(): DilRendererProps['tokens'] {
    const style = getComputedStyle(document.documentElement);
    const read = (name: string) =>
        style
            .getPropertyValue(name)
            .trim()
            .replace(/([\d.]+)rem\b/g, (_, size) => `${remPixels(Number(size) * 16)}px`);
    const own = [...styleTokens].map(name => [name, read(name)]).filter(([, value]) => value);

    return {
        ...Object.fromEntries(own),
        ...Object.fromEntries(Object.entries(themeTokens).map(([token, name]) => [token, read(name)])),
        '--background': 'transparent',
        '--font-dil': "'Onest', sans-serif",
        '--dil-font-mono': "'Menlo', monospace",
        '--dil-list-margin': '0',
        '--dil-list-indent': '3ex',
        '--dil-quote-margin': '0',
        '--dil-quote-padding': read('--spacing-md'),
        '--dil-quote-border': `3px solid ${read('--color-secondary-muted-border')}`,
        '--dil-quote-color': read('--color-secondary-muted-text'),
    };
}

export default function WidgetBlock({ source, streaming, fallback }: WidgetBlockProps) {
    const [appearance, setAppearance] = useState<'light' | 'dark'>('light');
    const [tokens, setTokens] = useState<DilRendererProps['tokens']>();
    const [failed, setFailed] = useState(false);

    const compact = useCompactScreen();

    // A phone's root size is larger, so the lengths are read again when the screen becomes one.
    useEffect(
        () =>
            onSystemBarThemeChange(({ dark }) => {
                setAppearance(dark ? 'dark' : 'light');
                setTokens(readTokens());
            }),
        [compact]
    );

    if (failed) return fallback;

    return (
        <DilRenderer
            mode="isolated"
            runtimeBaseUrl={RUNTIME_BASE_URL}
            text={source}
            isStreaming={streaming}
            showStatus={false}
            debug
            appearance={appearance}
            tokens={tokens}
            onError={({ code, kind }) => {
                if (unavailableCodes.has(code) || kind === 'source' || kind === 'limit') setFailed(true);
            }}
        />
    );
}
