import { Button } from '@clowdy/components/Button';
import { CopyButton } from '@clowdy/components/CopyButton';
import { Input } from '@clowdy/components/Input';
import { Popover } from '@clowdy/components/Popover';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { ToggleButtonGroup, ToggleButtonGroupItem } from '@clowdy/components/ToggleButtonGroup';
import * as m from '@clowdy/i18n/messages';
import { Paste, Undo } from '@clowdy/icons/14';
import { type CSSProperties, useEffect, useRef, useState } from 'react';

import {
    CUSTOM_PRESET_ID,
    DEFAULT_PRESET_ID,
    formatThemeString,
    hasSavedCustomConfig,
    presetsForMode,
    resolveModeConfig,
    type ThemeMode,
} from '../../colorScheme';
import {
    applyThemeString,
    getResolvedThemeMode,
    resetModeColorScheme,
    setModeColorPreset,
    setModeCustomColors,
    useColorSchemeState,
} from '../../theme';
import { ColorSwatchInput } from './ColorPickerPopover';
import styles from './ColorSchemeControls.module.css';

import type { Theme } from '@clowdy/constants';

const LIGHT_BASE_SWATCHES = ['#f8f7f5', '#ffffff', '#f4f6f9', '#f4f7f4', '#faf5f6', '#f6f3ee', '#eef2f6', '#f5f3f9'];
const DARK_BASE_SWATCHES = ['#242526', '#111214', '#14151a', '#121824', '#141d18', '#1c1622', '#1d1916', '#18181b'];
const ACCENT_SWATCHES = ['#d97348', '#5e6ad2', '#4f83f3', '#3f8a5c', '#d44d7a', '#a975f7', '#d9962b', '#e05a4f'];

function presetLabel(id: string): string {
    switch (id) {
        case 'default':
            return m.desktop_color_scheme_preset_default();
        case 'high-contrast':
            return m.desktop_color_scheme_preset_high_contrast();
        case 'pure':
            return m.desktop_color_scheme_preset_pure();
        case 'nordic':
            return m.desktop_color_scheme_preset_nordic();
        case 'botanical':
            return m.desktop_color_scheme_preset_botanical();
        case 'blossom':
            return m.desktop_color_scheme_preset_blossom();
        case 'linear':
            return m.desktop_color_scheme_preset_linear();
        case 'midnight':
            return m.desktop_color_scheme_preset_midnight();
        case 'evergreen':
            return m.desktop_color_scheme_preset_evergreen();
        case 'velvet':
            return m.desktop_color_scheme_preset_velvet();
        case CUSTOM_PRESET_ID:
            return m.desktop_color_scheme_preset_custom();
        default:
            return id;
    }
}

export interface ColorSchemeControlsProps {
    theme: Theme;
}

/**
 * Linear-style color scheme controls inside Settings -> Appearance -> Theme.
 * Lets users pick curated Light and Dark presets, tune Base, Accent, and Contrast live,
 * and copy or paste shareable theme strings.
 */
export function ColorSchemeControls({ theme }: ColorSchemeControlsProps) {
    const schemeState = useColorSchemeState();
    const [editedMode, setEditedMode] = useState<ThemeMode>(() =>
        theme === 'light' || theme === 'dark' ? theme : getResolvedThemeMode()
    );
    const [pasteOpen, setPasteOpen] = useState(false);
    const [pasteDraft, setPasteDraft] = useState('');
    const pasteButtonRef = useRef<HTMLButtonElement>(null);

    // Keep the edited mode aligned when the user explicitly switches Light or Dark cards above.
    useEffect(() => {
        if (theme === 'light' || theme === 'dark') {
            setEditedMode(theme);
        } else {
            setEditedMode(getResolvedThemeMode());
        }
    }, [theme]);

    const presets = presetsForMode(editedMode);
    const modeEntry = schemeState[editedMode];
    const activeConfig = resolveModeConfig(schemeState, editedMode);
    const themeString = formatThemeString(activeConfig);
    const showCustomPreset = hasSavedCustomConfig(modeEntry, editedMode);
    const isDefault = modeEntry.preset === DEFAULT_PRESET_ID && !showCustomPreset;

    const applyPastedText = (text: string): boolean => {
        const applied = applyThemeString(text);
        if (!applied) {
            toast.error({ message: m.desktop_color_scheme_paste_invalid() });
            return false;
        }
        setEditedMode(applied.mode);
        toast.success({
            message:
                applied.mode === 'dark' ? m.desktop_color_scheme_pasted_dark() : m.desktop_color_scheme_pasted_light(),
        });
        return true;
    };

    const handlePasteClick = async () => {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
            try {
                const clip = await navigator.clipboard.readText();
                if (clip.trim()) {
                    applyPastedText(clip);
                    return;
                }
            } catch {
                // Fall back to the manual paste popover when clipboard read is blocked.
            }
        }
        setPasteDraft('');
        setPasteOpen(true);
    };

    return (
        <SettingsLayout.Block data-settings-search-id="appearance.color-scheme">
            <div className={styles.container}>
                <div className={styles.header}>
                    <div className={styles.caption}>
                        <Text variant="sm" weight="medium">
                            {m.desktop_color_scheme()}
                        </Text>
                        <Text variant="sm" color="secondary">
                            {m.desktop_color_scheme_description()}
                        </Text>
                    </div>
                    <ToggleButtonGroup
                        aria-label={m.desktop_color_scheme_mode()}
                        size="sm"
                        selectedKeys={[editedMode]}
                        onSelectionChange={keys => {
                            if (keys.has('dark')) setEditedMode('dark');
                            else if (keys.has('light')) setEditedMode('light');
                        }}
                    >
                        <ToggleButtonGroupItem value="light">{m.desktop_light()}</ToggleButtonGroupItem>
                        <ToggleButtonGroupItem value="dark">{m.desktop_dark()}</ToggleButtonGroupItem>
                    </ToggleButtonGroup>
                </div>

                <div className={styles.presets} role="group" aria-label={m.desktop_color_scheme_presets()}>
                    {presets.map(preset => {
                        const active = modeEntry.preset === preset.id;
                        const label = presetLabel(preset.id);
                        return (
                            <button
                                key={preset.id}
                                type="button"
                                className={styles.presetButton}
                                aria-pressed={active}
                                onClick={() => setModeColorPreset(editedMode, preset.id)}
                            >
                                <span
                                    className={styles.presetDot}
                                    aria-hidden="true"
                                    style={{
                                        background: `linear-gradient(135deg, ${preset.config.base} 50%, ${preset.config.accent} 50%)`,
                                    }}
                                />
                                <span>{label}</span>
                            </button>
                        );
                    })}
                    {showCustomPreset && (
                        <button
                            type="button"
                            className={styles.presetButton}
                            aria-pressed={modeEntry.preset === CUSTOM_PRESET_ID}
                            onClick={() => setModeColorPreset(editedMode, CUSTOM_PRESET_ID)}
                        >
                            <span
                                className={styles.presetDot}
                                aria-hidden="true"
                                style={{
                                    background: `linear-gradient(135deg, ${modeEntry.custom.base} 50%, ${modeEntry.custom.accent} 50%)`,
                                }}
                            />
                            <span>{presetLabel(CUSTOM_PRESET_ID)}</span>
                        </button>
                    )}
                </div>

                <div className={styles.controlsGrid}>
                    <div className={styles.field}>
                        <Text variant="label" color="secondary">
                            {m.desktop_color_scheme_base()}
                        </Text>
                        <ColorSwatchInput
                            label={m.desktop_color_scheme_base()}
                            value={activeConfig.base}
                            quickSwatches={editedMode === 'dark' ? DARK_BASE_SWATCHES : LIGHT_BASE_SWATCHES}
                            onChange={base => setModeCustomColors(editedMode, { base })}
                        />
                    </div>

                    <div className={styles.field}>
                        <Text variant="label" color="secondary">
                            {m.desktop_color_scheme_accent()}
                        </Text>
                        <ColorSwatchInput
                            label={m.desktop_color_scheme_accent()}
                            value={activeConfig.accent}
                            quickSwatches={ACCENT_SWATCHES}
                            onChange={accent => setModeCustomColors(editedMode, { accent })}
                        />
                    </div>

                    <div className={styles.field}>
                        <div className={styles.fieldHeader}>
                            <Text variant="label" color="secondary">
                                {m.desktop_color_scheme_contrast()}
                            </Text>
                            <Text variant="label" color="secondary">
                                {activeConfig.contrast}
                            </Text>
                        </div>
                        <div className={styles.sliderWrap}>
                            <input
                                type="range"
                                min={0}
                                max={100}
                                step={1}
                                value={activeConfig.contrast}
                                aria-label={m.desktop_color_scheme_contrast()}
                                className={styles.slider}
                                style={{ '--slider-pct': `${activeConfig.contrast}%` } as CSSProperties}
                                onChange={event =>
                                    setModeCustomColors(editedMode, { contrast: Number(event.currentTarget.value) })
                                }
                            />
                        </div>
                    </div>
                </div>

                <div className={styles.actionsRow}>
                    <CopyButton variant="filled" size="sm" value={themeString}>
                        {m.desktop_color_scheme_copy()}
                    </CopyButton>

                    <Button
                        ref={pasteButtonRef}
                        variant="filled"
                        size="sm"
                        onPress={() => {
                            void handlePasteClick();
                        }}
                    >
                        <Paste />
                        {m.desktop_color_scheme_paste()}
                    </Button>
                    <Popover
                        triggerRef={pasteButtonRef}
                        isOpen={pasteOpen}
                        onOpenChange={setPasteOpen}
                        placement="bottom start"
                        spacing="sm"
                    >
                        <div className={styles.pastePopover}>
                            <Input
                                type="text"
                                size="sm"
                                autoFocus
                                className={styles.pasteInput}
                                aria-label={m.desktop_color_scheme_paste()}
                                placeholder={m.desktop_color_scheme_paste_placeholder()}
                                value={pasteDraft}
                                onChange={setPasteDraft}
                                onSubmit={() => {
                                    if (applyPastedText(pasteDraft)) setPasteOpen(false);
                                }}
                            />
                            <Button
                                variant="filled"
                                color="primary"
                                size="sm"
                                onPress={() => {
                                    if (applyPastedText(pasteDraft)) setPasteOpen(false);
                                }}
                            >
                                {m.desktop_color_scheme_apply()}
                            </Button>
                        </div>
                    </Popover>

                    <Button
                        variant="bordered"
                        size="sm"
                        className={styles.resetAction}
                        isDisabled={isDefault}
                        onPress={() => resetModeColorScheme(editedMode)}
                    >
                        <Undo />
                        {m.desktop_color_scheme_reset()}
                    </Button>
                </div>
            </div>
        </SettingsLayout.Block>
    );
}
