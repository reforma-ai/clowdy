import * as m from '@clowdy/i18n/messages';

import { Box } from '../Box';
import { Input } from '../Input';
import { Text } from '../Text';
import styles from './ConfirmTextField.module.css';

/** Stands for the text to type while the translated label is taken apart around it. */
const PLACEHOLDER = '\uFFFC';

export interface ConfirmTextFieldProps {
    /** What the person has to type. */
    text: string;
    value: string;
    onChange: (value: string) => void;
    isDisabled?: boolean;
    /** Enter in the field, once the text is typed. */
    onConfirm: () => void;
}

export function isConfirmTextTyped(text: string, value: string): boolean {
    return value.trim() === text.trim();
}

/** The field of a dialog for an action that must not happen by a stray press: it asks for a text, such as the name of what is deleted. It takes the focus. */
export function ConfirmTextField({ text, value, onChange, isDisabled, onConfirm }: ConfirmTextFieldProps) {
    const [before, after] = m.common_type_to_confirm({ text: PLACEHOLDER }).split(PLACEHOLDER);

    return (
        <Box as="label" gap="xs">
            <Text variant="md">
                {before}
                <code className={styles.text}>{text}</code>
                {after}
            </Text>
            <Input
                type="text"
                autoFocus
                aria-label={m.common_type_to_confirm({ text })}
                variant="bordered"
                value={value}
                isDisabled={isDisabled}
                autoComplete="off"
                spellCheck={false}
                onChange={onChange}
                onKeyDown={event => {
                    // The Enter that accepts composed text is not a confirmation.
                    if (event.key !== 'Enter' || event.nativeEvent.isComposing || !isConfirmTextTyped(text, value))
                        return;
                    event.preventDefault();
                    onConfirm();
                }}
            />
        </Box>
    );
}
