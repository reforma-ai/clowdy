import { Input } from '@clowdy/components/Input';
import { Popover, PopoverTrigger } from '@clowdy/components/Popover';
import { Pressable } from '@clowdy/components/Pressable';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown, ChevronUp } from '@clowdy/icons/10';
import { Pipette } from '@clowdy/icons/14';
import { type PointerEvent, useEffect, useRef, useState } from 'react';

import { clamp, hexToRgb, hsvToRgb, normalizeHex, pickReadableForeground, rgbToHex, rgbToHsv } from '../../colorMath';
import styles from './ColorPickerPopover.module.css';

export interface ColorBarPickerProps {
    label: string;
    value: string;
    quickSwatches: readonly string[];
    onChange: (hex: string) => void;
}

/**
 * Linear-style full-width colored bar trigger (`#HEX` in auto-contrast ink with pipette and chevrons)
 * opening an accessible 2D HSV + hue + quick-swatches + hex input popover.
 */
export function ColorBarPicker({ label, value, quickSwatches, onChange }: ColorBarPickerProps) {
    const normalized = normalizeHex(value) ?? '#000000';
    const foreground = pickReadableForeground(normalized);
    const [draft, setDraft] = useState(normalized.toUpperCase());
    const [hsv, setHsv] = useState(() => rgbToHsv(hexToRgb(normalized)));
    const svRef = useRef<HTMLDivElement>(null);
    const hueRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        setDraft(normalized.toUpperCase());
        const next = rgbToHsv(hexToRgb(normalized));
        setHsv(prev => ({
            // Keep prior hue on white/gray/black and prior saturation on pure black.
            h: next.s < 0.001 || next.v < 0.001 ? prev.h : next.h,
            s: next.v < 0.001 ? prev.s : next.s,
            v: next.v,
        }));
    }, [normalized]);

    const emitHsv = (next: { h: number; s: number; v: number }) => {
        setHsv(next);
        const hex = rgbToHex(hsvToRgb(next));
        setDraft(hex.toUpperCase());
        onChange(hex);
    };

    const updateSvFromPointer = (event: PointerEvent<HTMLDivElement>) => {
        const rect = svRef.current?.getBoundingClientRect();
        if (!rect || rect.width <= 0 || rect.height <= 0) return;

        const s = clamp((event.clientX - rect.left) / rect.width, 0, 1);
        const v = clamp(1 - (event.clientY - rect.top) / rect.height, 0, 1);
        emitHsv({ h: hsv.h, s, v });
    };

    const updateHueFromPointer = (event: PointerEvent<HTMLDivElement>) => {
        const rect = hueRef.current?.getBoundingClientRect();
        if (!rect || rect.width <= 0) return;

        const h = clamp((event.clientX - rect.left) / rect.width, 0, 1) * 360;
        emitHsv({ h: h >= 360 ? 359.9 : h, s: hsv.s, v: hsv.v });
    };

    const commitDraft = (raw: string) => {
        const parsed = normalizeHex(raw);
        if (parsed) {
            setDraft(parsed.toUpperCase());
            if (parsed !== normalized) onChange(parsed);
        } else {
            setDraft(normalized.toUpperCase());
        }
    };

    const pureHueHex = rgbToHex(hsvToRgb({ h: hsv.h, s: 1, v: 1 }));
    const saturationPct = Math.round(hsv.s * 100);
    const brightnessPct = Math.round(hsv.v * 100);
    const hueDeg = Math.round(hsv.h);

    return (
        <PopoverTrigger>
            <Pressable>
                <button
                    type="button"
                    className={styles.colorBar}
                    aria-label={label}
                    style={{ backgroundColor: normalized, color: foreground }}
                >
                    <span className={styles.barLeading}>
                        <Pipette aria-hidden="true" />
                        <span className={styles.barHex}>{normalized.toUpperCase()}</span>
                    </span>
                    <span className={styles.barChevrons} aria-hidden="true">
                        <ChevronUp />
                        <ChevronDown />
                    </span>
                </button>
            </Pressable>
            <Popover placement="bottom end" spacing="md">
                <div className={styles.popoverBody}>
                    <div
                        ref={svRef}
                        className={styles.svArea}
                        style={{ backgroundColor: pureHueHex }}
                        onPointerDown={event => {
                            event.currentTarget.setPointerCapture?.(event.pointerId);
                            updateSvFromPointer(event);
                        }}
                        onPointerMove={event => {
                            if (event.buttons !== 1) return;
                            updateSvFromPointer(event);
                        }}
                    >
                        <div className={styles.svWhite} />
                        <div className={styles.svBlack} />
                        <input
                            type="range"
                            min={0}
                            max={100}
                            step={1}
                            value={saturationPct}
                            aria-label={`${label} ${m.desktop_color_picker_saturation()}`}
                            aria-valuetext={`${saturationPct}%`}
                            className={styles.srSlider}
                            onChange={event => emitHsv({ ...hsv, s: Number(event.currentTarget.value) / 100 })}
                        />
                        <input
                            type="range"
                            min={0}
                            max={100}
                            step={1}
                            value={brightnessPct}
                            aria-label={`${label} ${m.desktop_color_picker_brightness()}`}
                            aria-valuetext={`${brightnessPct}%`}
                            className={styles.srSlider}
                            onChange={event => emitHsv({ ...hsv, v: Number(event.currentTarget.value) / 100 })}
                        />
                        <div
                            className={styles.svThumb}
                            style={{
                                left: `${hsv.s * 100}%`,
                                top: `${(1 - hsv.v) * 100}%`,
                                backgroundColor: normalized,
                            }}
                        />
                    </div>
                    <div
                        ref={hueRef}
                        className={styles.hueBar}
                        onPointerDown={event => {
                            event.currentTarget.setPointerCapture?.(event.pointerId);
                            updateHueFromPointer(event);
                        }}
                        onPointerMove={event => {
                            if (event.buttons !== 1) return;
                            updateHueFromPointer(event);
                        }}
                    >
                        <input
                            type="range"
                            min={0}
                            max={360}
                            step={1}
                            value={hueDeg}
                            aria-label={`${label} ${m.desktop_color_picker_hue()}`}
                            aria-valuetext={`${hueDeg}°`}
                            className={styles.srSlider}
                            onChange={event => {
                                const nextH = Number(event.currentTarget.value);
                                emitHsv({ ...hsv, h: nextH >= 360 ? 359.9 : nextH });
                            }}
                        />
                        <div
                            className={styles.hueThumb}
                            style={{
                                left: `${(hsv.h / 360) * 100}%`,
                                backgroundColor: pureHueHex,
                            }}
                        />
                    </div>
                    <div className={styles.quickRow}>
                        {quickSwatches.map(swatch => {
                            const swatchNorm = normalizeHex(swatch) ?? swatch;
                            return (
                                <button
                                    key={swatchNorm}
                                    type="button"
                                    className={styles.quickSwatch}
                                    style={{ backgroundColor: swatchNorm }}
                                    aria-label={swatchNorm.toUpperCase()}
                                    aria-pressed={swatchNorm === normalized}
                                    onClick={() => onChange(swatchNorm)}
                                />
                            );
                        })}
                    </div>
                    <Input
                        type="text"
                        size="sm"
                        aria-label={`${label} hex`}
                        value={draft}
                        onChange={next => {
                            setDraft(next);
                            const cleaned = next.trim();
                            if (/^#?[0-9a-fA-F]{6}$/.test(cleaned)) {
                                const parsed = normalizeHex(cleaned);
                                if (parsed && parsed !== normalized) onChange(parsed);
                            }
                        }}
                        onBlur={() => commitDraft(draft)}
                        onSubmit={() => commitDraft(draft)}
                    />
                </div>
            </Popover>
        </PopoverTrigger>
    );
}
