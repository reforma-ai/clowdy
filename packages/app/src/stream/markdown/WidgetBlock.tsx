import { DilRenderer } from '@snackbit/opendil';
import { useEffect, useState } from 'react';

import { onSystemBarThemeChange } from '../../theme';

import type { DilRendererProps } from '@snackbit/opendil';
import type { ReactNode } from 'react';

export interface WidgetBlockProps {
    source: string;
    streaming: boolean;
    fallback: ReactNode;
}

const themeTokens = {
    '--background': '--color-surface',
    '--foreground': '--color-text',
    '--card': '--color-surface-float',
    '--card-foreground': '--color-text',
    '--border': '--color-surface-border',
    '--muted': '--color-secondary-muted-light',
    '--muted-foreground': '--color-secondary-muted-text',
    '--primary': '--color-primary',
    '--primary-foreground': '--color-primary-content',
    '--ring': '--color-focus-ring',
    '--radius': '--radius-lg',
    '--chart-1': '--color-primary',
} as const;

const unavailableCodes = new Set([
    'frame-startup-failed',
    'parser-crashed',
    'runtime-crashed',
    'worker-blocked-policy',
    'wasm-blocked',
]);

function readTokens(): DilRendererProps['tokens'] {
    const style = getComputedStyle(document.documentElement);

    return Object.fromEntries(
        Object.entries(themeTokens).map(([token, property]) => [token, style.getPropertyValue(property).trim()])
    );
}

export default function WidgetBlock({ source, streaming, fallback }: WidgetBlockProps) {
    const [appearance, setAppearance] = useState<'light' | 'dark'>('light');
    const [tokens, setTokens] = useState<DilRendererProps['tokens']>();
    const [failed, setFailed] = useState(false);

    useEffect(
        () =>
            onSystemBarThemeChange(({ dark }) => {
                setAppearance(dark ? 'dark' : 'light');
                setTokens(readTokens());
            }),
        []
    );

    if (failed) return fallback;

    return (
        <DilRenderer
            mode="isolated"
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
