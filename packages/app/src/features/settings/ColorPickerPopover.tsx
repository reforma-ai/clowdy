import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { ColorArea } from '@clowdy/components/ColorArea';
import { ColorInput } from '@clowdy/components/ColorInput';
import { ColorSlider } from '@clowdy/components/ColorSlider';
import { Popover } from '@clowdy/components/Popover';
import { Show } from '@clowdy/components/Show';
import { ColorSwatch, parseColorValue } from '@clowdy/components/Swatch';
import * as m from '@clowdy/i18n/messages';
import { Pipette } from '@clowdy/icons/14';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ColorPicker } from 'react-aria-components';

import { normalizeHex } from '../../colorMath';
import styles from './ColorPickerPopover.module.css';

import type { Color } from 'react-stately';

interface EyeDropperResult {
    sRGBHex: string;
}

interface EyeDropperInstance {
    open: () => Promise<EyeDropperResult>;
}

type EyeDropperConstructor = new () => EyeDropperInstance;

function getEyeDropper(): EyeDropperConstructor | null {
    if (typeof window === 'undefined') return null;

    return (window as Window & { EyeDropper?: EyeDropperConstructor }).EyeDropper ?? null;
}

const FALLBACK_COLOR = parseColorValue('#000000')!;

export interface ColorFieldProps {
    label: string;
    value: string;
    quickSwatches: readonly string[];
    onChange: (hex: string) => void;
}

/**
 * Reforma-native color field (`ColorInput` + `ColorSwatch` trigger) opening a popover built from
 * Reforma's `ColorArea`, `ColorSlider`, `ColorSwatch`, and native `EyeDropper` support.
 */
export function ColorBarPicker({ label, value, quickSwatches, onChange }: ColorFieldProps) {
    const normalized = normalizeHex(value) ?? '#000000';
    const parsed = useMemo(
        () => parseColorValue(normalized)?.toFormat('hsb') ?? FALLBACK_COLOR.toFormat('hsb'),
        [normalized]
    );
    const [open, setOpen] = useState(false);
    const [pickerColor, setPickerColor] = useState<Color>(parsed);
    const [eyeDropperSupported, setEyeDropperSupported] = useState(false);
    const [isPickingColor, setIsPickingColor] = useState(false);
    const fieldRef = useRef<HTMLDivElement>(null);
    const lastEmittedHexRef = useRef<string | null>(null);

    useEffect(() => {
        setEyeDropperSupported(Boolean(getEyeDropper()));
    }, []);

    // Keep React Aria's internal HSB color object intact while dragging through black/white so hue/saturation never snap.
    useEffect(() => {
        if (lastEmittedHexRef.current === normalized) return;
        lastEmittedHexRef.current = null;
        setPickerColor(parsed);
    }, [normalized, parsed]);

    const emitColor = useCallback(
        (nextColor: Color) => {
            const hex = nextColor.toString('hex').toLowerCase();
            lastEmittedHexRef.current = hex;
            setPickerColor(nextColor);
            if (hex !== normalized) onChange(hex);
        },
        [normalized, onChange]
    );

    const handleEyeDropper = useCallback(async () => {
        const EyeDropper = getEyeDropper();
        if (!EyeDropper) return;

        setIsPickingColor(true);
        try {
            const result = await new EyeDropper().open();
            const picked = normalizeHex(result.sRGBHex);
            if (picked) {
                lastEmittedHexRef.current = null;
                onChange(picked);
            }
        } catch {
            // Cancelled eye dropper leaves the color unchanged.
        } finally {
            setIsPickingColor(false);
        }
    }, [onChange]);

    return (
        <>
            <ColorInput
                ref={fieldRef}
                aria-label={label}
                value={normalized}
                format="hex"
                showAlpha={false}
                size="sm"
                variant="filled"
                isActive={open}
                onChange={next => {
                    const hex = next ? normalizeHex(next) : null;
                    if (hex && hex !== normalized) {
                        lastEmittedHexRef.current = null;
                        onChange(hex);
                    }
                }}
            >
                {state => (
                    <ColorSwatch
                        slot="swatch"
                        color={state.color ?? normalized}
                        size="sm"
                        aria-label={label}
                        onPress={() => setOpen(prev => !prev)}
                    />
                )}
            </ColorInput>

            <Popover triggerRef={fieldRef} isOpen={open} onOpenChange={setOpen} placement="bottom end" spacing="md">
                <div className={styles.popoverBody}>
                    <ColorPicker value={pickerColor} onChange={emitColor}>
                        <Box gap="md" fullWidth>
                            <ColorArea
                                colorSpace="hsb"
                                xChannel="saturation"
                                yChannel="brightness"
                                aria-label={`${label} ${m.desktop_color_picker_saturation()}`}
                            />

                            <Box direction="row" align="center" gap="md" fullWidth>
                                <Show when={eyeDropperSupported}>
                                    <Button
                                        variant="filled"
                                        color={isPickingColor ? 'primary' : 'secondary'}
                                        size="sm"
                                        iconOnly
                                        aria-label={m.desktop_color_picker_eyedropper()}
                                        tooltip={m.desktop_color_picker_eyedropper()}
                                        isDisabled={isPickingColor}
                                        isPressed={isPickingColor}
                                        onPress={handleEyeDropper}
                                    >
                                        <Pipette aria-hidden />
                                    </Button>
                                </Show>

                                <Box grow fullWidth>
                                    <ColorSlider
                                        channel="hue"
                                        colorSpace="hsb"
                                        aria-label={`${label} ${m.desktop_color_picker_hue()}`}
                                    />
                                </Box>
                            </Box>
                        </Box>
                    </ColorPicker>

                    <div className={styles.quickRow}>
                        {quickSwatches.map(swatch => {
                            const swatchNorm = normalizeHex(swatch) ?? swatch;
                            const isSelected = swatchNorm === normalized;

                            return (
                                <ColorSwatch
                                    key={swatchNorm}
                                    color={swatchNorm}
                                    size="xs"
                                    className={isSelected ? styles.quickSwatchActive : undefined}
                                    aria-label={swatchNorm.toUpperCase()}
                                    onPress={() => {
                                        lastEmittedHexRef.current = null;
                                        onChange(swatchNorm);
                                    }}
                                />
                            );
                        })}
                    </div>
                </div>
            </Popover>
        </>
    );
}
