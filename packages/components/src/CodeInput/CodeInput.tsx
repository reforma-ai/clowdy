import { cn } from '@clowdy/lib';
import { Fragment, type Ref, useEffect, useRef, useState } from 'react';

import { For } from '../For';
import { useMergedRef } from '../hooks/useMergedRef';
import styles from './CodeInput.module.css';

export type CodeInputProps = {
    value: string;
    /** Normalized characters up to `length`: digits only in `numeric` mode, uppercase alphanumeric in `alphanumeric` mode. */
    onChange: (value: string) => void;
    /** Enter in the field. */
    onSubmit?: () => void;
    length?: number;
    /** Optional visual dash separator inserted after every `groupSize` boxes (for example `4` on an 8-box code). */
    groupSize?: number;
    /** Character set accepted by the field (`numeric` by default). */
    mode?: 'numeric' | 'alphanumeric';
    /** `lg` is the large field height. `md` is a normal field height. Both fill the row. */
    size?: 'md' | 'lg';
    /** Give the characters a single field background. */
    appearance?: 'segmented' | 'joined';
    autoFocus?: boolean;
    isDisabled?: boolean;
    /** Keeps focus and the characters while a code is checked. */
    isReadOnly?: boolean;
    isInvalid?: boolean;
    id?: string;
    name?: string;
    'aria-label': string;
    'aria-describedby'?: string;
    ref?: Ref<HTMLInputElement>;
    className?: string;
};

function sanitizeCode(raw: string, mode: 'numeric' | 'alphanumeric', length: number): string {
    if (mode === 'alphanumeric')
        return raw
            .toUpperCase()
            .replace(/[^A-Z0-9]/g, '')
            .slice(0, length);
    return raw.replace(/\D/g, '').slice(0, length);
}

/**
 * A one-time code input with one visual box per character. A single real input lies over the boxes, so typing, paste, the
 * browser's `one-time-code` autofill, password managers and the arrow keys work as in any field; the boxes only draw
 * its characters and where its caret or selection is.
 */
export function CodeInput({
    value,
    onChange,
    onSubmit,
    length = 6,
    groupSize,
    mode = 'numeric',
    size = 'lg',
    appearance = 'segmented',
    autoFocus,
    isDisabled,
    isReadOnly,
    isInvalid,
    ref,
    className,
    ...aria
}: CodeInputProps) {
    const inputRef = useRef<HTMLInputElement>(null);
    const mergedRef = useMergedRef(inputRef, ref);
    const [isFocused, setIsFocused] = useState(false);
    // The field's own selection, so the boxes show where the caret is, or which characters are selected.
    const [selection, setSelection] = useState({ start: 0, end: 0 });
    const characters = value.slice(0, length);
    // Never past the characters: the value can shrink under the caret, as when a refused code is cleared.
    const caret = Math.min(selection.start, characters.length, length - 1);
    const isActive = (index: number) =>
        selection.end > selection.start ? index >= selection.start && index < selection.end : index === caret;

    const trackSelection = (input: HTMLInputElement) =>
        setSelection({
            start: input.selectionStart ?? input.value.length,
            end: input.selectionEnd ?? input.value.length,
        });

    // Past Modal.open(), which moves focus to the dialog after mount.
    useEffect(() => {
        if (!autoFocus) {
            return;
        }

        const timer = setTimeout(() => inputRef.current?.focus(), 50);

        return () => clearTimeout(timer);
    }, [autoFocus]);

    return (
        <div
            className={cn(styles.root, className)}
            data-size={size}
            data-appearance={appearance}
            data-grouped={groupSize ? 'true' : undefined}
            data-disabled={isDisabled || undefined}
            data-invalid={isInvalid || undefined}
        >
            <For each={Array.from({ length }, (_, index) => index)}>
                {index => (
                    <Fragment key={index}>
                        {groupSize && index > 0 && index % groupSize === 0 && (
                            <span className={styles.separator} aria-hidden="true" data-separator>
                                -
                            </span>
                        )}
                        <div
                            className={styles.box}
                            data-box
                            data-active={(isFocused && isActive(index)) || undefined}
                            data-filled={index < characters.length || undefined}
                            aria-hidden="true"
                        >
                            {characters[index]}
                        </div>
                    </Fragment>
                )}
            </For>
            <input
                {...aria}
                ref={mergedRef}
                className={styles.input}
                type="text"
                inputMode={mode === 'alphanumeric' ? 'text' : 'numeric'}
                autoComplete="one-time-code"
                autoCapitalize={mode === 'alphanumeric' ? 'characters' : undefined}
                pattern={mode === 'alphanumeric' ? '[A-Za-z0-9]*' : '[0-9]*'}
                spellCheck={false}
                // No maxLength: it would cut a pasted `ABCD-EFGH` or `123 456` before separators are dropped.
                value={characters}
                disabled={isDisabled}
                readOnly={isReadOnly}
                aria-invalid={isInvalid || undefined}
                onChange={event => {
                    trackSelection(event.target);
                    onChange(sanitizeCode(event.target.value, mode, length));
                }}
                onKeyDown={event => {
                    if (event.key === 'Enter') {
                        onSubmit?.();
                    }
                }}
                onSelect={event => trackSelection(event.currentTarget)}
                onFocus={event => {
                    setIsFocused(true);
                    trackSelection(event.currentTarget);
                }}
                onBlur={() => setIsFocused(false)}
            />
        </div>
    );
}

CodeInput.displayName = 'CodeInput';
