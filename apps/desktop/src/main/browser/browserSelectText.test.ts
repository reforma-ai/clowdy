import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

import { SELECT_TEXT_FUNCTION } from './browserSelectText';

class Input {
    type = 'text';
    selection: [number, number] | undefined;
    constructor(readonly value: string) {}
    setSelectionRange(start: number, end: number) {
        this.selection = [start, end];
    }
}
class TextArea extends Input {}
const select = runInNewContext(`(${SELECT_TEXT_FUNCTION})`, {
    HTMLInputElement: Input,
    HTMLTextAreaElement: TextArea,
}) as (this: unknown, text: string, prefix: string, suffix: string, selectionType: string, preview?: boolean) => string;

describe('browser text selection', () => {
    it('selects the matching text and cursor positions with UTF-16 offsets', () => {
        const input = new Input('A😀 beta end');
        expect(select.call(input, 'beta', '', '', 'text')).toBe('ok');
        expect(input.selection).toEqual([4, 8]);
        expect(select.call(input, 'beta', '', '', 'cursor_before')).toBe('ok');
        expect(input.selection).toEqual([4, 4]);
        expect(select.call(input, 'beta', '', '', 'cursor_after')).toBe('ok');
        expect(input.selection).toEqual([8, 8]);
    });

    it('requires a unique match including overlapping matches, and uses surrounding text to disambiguate', () => {
        const input = new TextArea('banana banana');
        expect(select.call(input, 'ana', '', '', 'text')).toBe('ambiguous');
        expect(input.selection).toBeUndefined();
        expect(select.call(input, 'ana', 'b', 'na ', 'text')).toBe('ok');
        expect(input.selection).toEqual([1, 4]);
        expect(select.call(input, 'missing', '', '', 'text')).toBe('ambiguous');
    });

    it('selects or places a cursor in a plain-text contenteditable element', () => {
        const node = { nodeType: 3, data: 'alpha beta end' };
        let selection: [number, number] | undefined;
        const editable = {
            isContentEditable: true,
            childNodes: [node],
            firstChild: node,
            ownerDocument: {
                getSelection: () => ({
                    setBaseAndExtent: (_anchor: object, start: number, _focus: object, end: number) => {
                        selection = [start, end];
                    },
                }),
            },
        };
        expect(select.call(editable, 'beta', 'alpha ', ' end', 'text', true)).toBe('ok');
        expect(selection).toBeUndefined();
        expect(select.call(editable, 'beta', 'alpha ', ' end', 'text')).toBe('ok');
        expect(selection).toEqual([6, 10]);
        expect(select.call(editable, 'beta', '', '', 'cursor_after')).toBe('ok');
        expect(selection).toEqual([10, 10]);
        expect(select.call({ ...editable, childNodes: [node, node] }, 'beta', '', '', 'text')).toBe('unsupported');
    });

    it('preflights without selection and repeats the security check when the type changes', () => {
        const input = new Input('secret');
        expect(select.call(input, 'secret', '', '', 'text', true)).toBe('ok');
        expect(input.selection).toBeUndefined();
        input.type = 'password';
        expect(select.call(input, 'secret', '', '', 'text', false)).toBe('secure');
        expect(input.selection).toBeUndefined();
        input.type = 'email';
        expect(select.call(input, 'secret', '', '', 'text', true)).toBe('unsupported');
    });

    it('refuses password fields, unsupported elements and input types without changing selection', () => {
        const password = new Input('secret');
        password.type = 'password';
        expect(select.call(password, 'secret', '', '', 'text')).toBe('secure');
        expect(password.selection).toBeUndefined();
        expect(select.call({}, 'secret', '', '', 'text')).toBe('unsupported');
        const invalid = new Input('42');
        invalid.setSelectionRange = () => {
            throw new Error('Invalid input type');
        };
        expect(select.call(invalid, '42', '', '', 'text')).toBe('unsupported');
        expect(invalid.selection).toBeUndefined();
    });
});
