import * as m from '@clowdy/i18n/messages';
import { Eye, EyeClosed } from '@clowdy/icons/20';
import { observer } from 'mobx-react-lite';
import { type Ref, useState } from 'react';

import { Button } from '../Button';
import { INPUT_CONTROL_AFFIX, Input, type InputProps, type TextInputProps } from './Input';

/** A text field's props: a password is text, so `onChange` gets a string. */
export interface PasswordInputProps extends Omit<Extract<InputProps, TextInputProps>, 'type' | 'suffix'> {
    autoComplete?: string;
    placeholder?: string;
    ref?: Ref<HTMLInputElement>;
}

const ICON_SIZE_MAP = {
    xs: 12,
    sm: 14,
    md: 16,
    lg: 20,
};

export const PasswordInput = observer(function PasswordInput({
    className,
    isDisabled,
    size = 'md',
    ...props
}: PasswordInputProps) {
    const [showPassword, setShowPassword] = useState(false);

    const handleTogglePassword = () => {
        setShowPassword(prev => !prev);
    };

    const inputProps = {
        ...props,
        size,
        type: showPassword ? 'text' : 'password',
        className,
        isDisabled,
        autoComplete: props.autoComplete ?? 'current-password',
    } as InputProps;

    return (
        <Input {...inputProps}>
            <Button
                slot="suffix"
                data-input-affix={INPUT_CONTROL_AFFIX}
                type="button"
                variant="filling"
                size="xs"
                iconOnly
                isDisabled={isDisabled}
                tooltip={showPassword ? m.common_hide_password() : m.common_show_password()}
                onPress={handleTogglePassword}
            >
                {showPassword ? (
                    <Eye aria-hidden="true" size={ICON_SIZE_MAP[size]} />
                ) : (
                    <EyeClosed aria-hidden="true" size={ICON_SIZE_MAP[size]} />
                )}
            </Button>
        </Input>
    );
});

PasswordInput.displayName = 'PasswordInput';
