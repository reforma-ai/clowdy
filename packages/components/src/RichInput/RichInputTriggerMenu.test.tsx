// @vitest-environment happy-dom
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';

import { RichInputTriggerMenu } from './RichInputTriggerMenu';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('opens the suggestion list in the editor document', async () => {
    const child = new Window({ url: 'https://example.test/' });
    child.innerWidth = 400;
    child.innerHeight = 300;
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () =>
        root.render(
            <RichInputTriggerMenu
                ownerDocument={child.document as unknown as Document}
                isOpen
                anchor={{ x: 350, top: 200, bottom: 220 }}
                items={[{ value: 'one', label: 'One' }]}
                selectedKey="one"
                accessibilityLabel="Suggestions"
                onSelect={() => {}}
            />
        )
    );
    expect(child.document.querySelector('[role="listbox"]')).not.toBeNull();
    const menu = child.document.querySelector<HTMLElement>('[role="presentation"]')!;
    expect(menu.style.left).toBe('132px');
    expect(menu.style.bottom).toBe('108px');
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    act(() => root.unmount());
    host.remove();
    await child.happyDOM.close();
});
