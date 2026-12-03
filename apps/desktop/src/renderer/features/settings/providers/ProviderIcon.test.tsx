// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ProviderIcon } from './ProviderIcon';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const WITH_MARK = [
    'claude',
    'codex',
    'cursor',
    'kimi',
    'qwen',
    'opencode',
    'antigravity',
    'copilot',
    'grok',
    'hermes',
    'pi',
];

let container: HTMLDivElement;
let reactRoot: Root;

/** Draws the icon of `agentId` and returns its `<svg>`. */
function draw(agentId: string) {
    act(() => reactRoot.render(<ProviderIcon agentId={agentId} />));

    return container.querySelector('svg')!;
}

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
});

afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
});

describe('ProviderIcon', () => {
    it.each(WITH_MARK)('draws a mark of its own for %s, not the ring', agentId => {
        const svg = draw(agentId);

        expect(svg.querySelector('path, polygon')).not.toBeNull();
        expect(svg.querySelector('circle')).toBeNull();
    });

    it('gives every agent a different mark', () => {
        const drawn = WITH_MARK.map(agentId => draw(agentId).innerHTML);

        expect(new Set(drawn).size).toBe(WITH_MARK.length);
    });

    it('draws marks that follow the text colour, except the brand colour of Claude', () => {
        for (const agentId of WITH_MARK.filter(agentId => agentId !== 'claude')) {
            const svg = draw(agentId);

            expect(svg.innerHTML, agentId).not.toMatch(/fill="(?!none)/);
            expect(svg.getAttribute('class'), agentId).toContain('clowdy-icon');
        }
    });

    it('draws a plain ring for an agent without a mark', () => {
        expect(draw('unknown-agent').querySelector('circle')).not.toBeNull();
    });
});
