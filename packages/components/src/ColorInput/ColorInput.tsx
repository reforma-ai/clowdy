import { useCallback, useState } from 'react';

import { HexColorEditor } from './ui/HexColorEditor';

import type { HTMLAttributes, ReactNode, Ref } from 'react';
import type { Color } from 'react-stately';
import type { InputSize } from '../Input';
import type { ColorInputChangeDetails, ColorInputFormat } from './value';

export type ColorInputSize = InputSize;
export type ColorInputVariant = 'filled' | 'bordered';
export type ColorInputValue = string | Color | null;

export interface ColorInputRenderState extends ColorInputChangeDetails {
    inputValue: string;
    isInvalid: boolean;
}

export interface ColorInputProps
    extends Omit<HTMLAttributes<HTMLDivElement>, 'children' | 'defaultValue' | 'onChange'> {
    ref?: Ref<HTMLDivElement | null>;
    inputRef?: Ref<HTMLInputElement | null>;
    value?: ColorInputValue;
    defaultValue?: ColorInputValue;
    onChange?: (value: string | null, details: ColorInputChangeDetails) => void;
    size?: ColorInputSize;
    variant?: ColorInputVariant;
    format?: ColorInputFormat;
    showAlpha?: boolean;
    placeholder?: string;
    isDisabled?: boolean;
    isReadOnly?: boolean;
    isInvalid?: boolean;
    isActive?: boolean;
    autoFocus?: boolean;
    name?: string;
    form?: string;
    children?: ReactNode | ((state: ColorInputRenderState) => ReactNode);
}

export interface ColorInputEditorProps extends Omit<ColorInputProps, 'value' | 'defaultValue' | 'onChange'> {
    currentValue: ColorInputValue | undefined;
    requestedFormat: ColorInputFormat;
    onValueChange: (value: string | null, details: ColorInputChangeDetails) => void;
}

export function ColorInput({ value, defaultValue = '#000000', onChange, format = 'auto', ...props }: ColorInputProps) {
    const isControlled = value !== undefined;
    const [localValue, setLocalValue] = useState<ColorInputValue>(defaultValue);
    const currentValue = isControlled ? value : localValue;

    const handleValueChange = useCallback(
        (nextValue: string | null, details: ColorInputChangeDetails) => {
            if (!isControlled) {
                setLocalValue(nextValue);
            }

            onChange?.(nextValue, details);
        },
        [isControlled, onChange]
    );

    return (
        <HexColorEditor
            {...props}
            currentValue={currentValue}
            requestedFormat={format}
            onValueChange={handleValueChange}
        />
    );
}

ColorInput.displayName = 'ColorInput';
