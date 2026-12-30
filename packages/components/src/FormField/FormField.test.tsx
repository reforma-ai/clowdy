// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SettingsLayout } from '../SettingsLayout';
import { Switch } from '../Switch';
import { Textarea } from '../Textarea';
import { FormField } from './FormField';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

describe('FormField with a Textarea', () => {
    it('labels a disabled textarea and leaves no React prop on the element', () => {
        act(() =>
            root.render(
                <FormField layout="vertical" isDisabled>
                    <FormField.Label>Command</FormField.Label>
                    <Textarea />
                </FormField>
            )
        );

        const textarea = container.querySelector('textarea')!;
        const label = container.querySelector('label')!;

        expect([
            label.htmlFor === textarea.id,
            textarea.disabled,
            textarea.hasAttribute('isdisabled'),
            textarea.hasAttribute('isinvalid'),
        ]).toEqual([true, true, false, false]);
    });
});

describe('FormField description', () => {
    it.each([
        ['top', ['label', 'description', 'control']],
        ['bottom', ['label', 'control', 'description']],
    ] as const)('stands at the %s and still describes the control', (descriptionPlacement, order) => {
        act(() =>
            root.render(
                <FormField layout="vertical" descriptionPlacement={descriptionPlacement}>
                    <FormField.Label>Command</FormField.Label>
                    <FormField.Description>Runs on start</FormField.Description>
                    <Textarea />
                </FormField>
            )
        );

        const slots = [...container.querySelectorAll('[data-slot]')]
            .map(element => element.getAttribute('data-slot'))
            .filter(slot => slot !== 'copy');

        expect(slots).toEqual(order);
        expect(container.querySelector('textarea')!.getAttribute('aria-describedby')).toBe(
            container.querySelector('[data-slot="description"]')!.id
        );
    });
});

describe('FormField errors', () => {
    it('reserves space and describes the control only while the error has content', () => {
        const draw = (error: string | boolean | null | undefined) =>
            act(() =>
                root.render(
                    <FormField layout="vertical">
                        <FormField.Label>Command</FormField.Label>
                        <Textarea />
                        <FormField.Error>{error}</FormField.Error>
                    </FormField>
                )
            );

        for (const empty of [undefined, null, false, true, '']) {
            draw(empty);
            expect(container.querySelector('[data-has-error]')).toBeNull();
            expect(container.querySelector('[role="alert"]')).toBeNull();
            expect(container.querySelector('textarea')!.getAttribute('aria-describedby')).toBeNull();
        }

        draw('Enter a command');
        const alert = container.querySelector('[role="alert"]')!;
        expect(alert.textContent).toBe('Enter a command');
        expect(container.querySelector('[data-has-error]')).not.toBeNull();
        expect(container.querySelector('textarea')!.getAttribute('aria-describedby')).toBe(alert.id);

        draw('');
        expect(container.querySelector('[data-has-error]')).toBeNull();
        expect(container.querySelector('textarea')!.getAttribute('aria-describedby')).toBeNull();
    });
});

describe('SettingsLayout.Row', () => {
    it('names its switch by the title and describes it by the description', () => {
        act(() =>
            root.render(
                <SettingsLayout.Row title="Sleep" description="Keep the Mac awake while agents work">
                    <Switch />
                </SettingsLayout.Row>
            )
        );

        const control = container.querySelector('input')!;
        const text = (attribute: string) => document.getElementById(control.getAttribute(attribute)!)?.textContent;

        expect([text('aria-labelledby'), text('aria-describedby')]).toEqual([
            'Sleep',
            'Keep the Mac awake while agents work',
        ]);
    });

    it('names a textarea by the title', () => {
        act(() =>
            root.render(
                <SettingsLayout.Row title="Environment" stacked>
                    <Textarea />
                </SettingsLayout.Row>
            )
        );

        const textarea = container.querySelector('textarea')!;

        expect(document.getElementById(textarea.getAttribute('aria-labelledby')!)?.textContent).toBe('Environment');
    });
});
