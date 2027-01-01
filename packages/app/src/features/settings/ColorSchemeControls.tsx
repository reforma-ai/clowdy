import { Button } from '@clowdy/components/Button';
import { copyWithFeedback } from '@clowdy/components/CopyButton';
import { Input } from '@clowdy/components/Input';
import { ListBoxItem, Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Copy, More, PaintBucket, Paste, Undo } from '@clowdy/icons/14';
import { type CSSProperties, Fragment, useEffect, useRef, useState } from 'react';

import { pickReadableForeground } from '../../colorMath';
import {
    type ColorSchemeConfig,
    type ColorSchemePreset,
    CUSTOM_THEME_ID,
    DEFAULT_PRESET_ID,
    formatThemeString,
    presetsForMode,
    resolveActiveId,
    resolveModeConfig,
    resolveWindowTranslucency,
    type ThemeMode,
} from '../../colorScheme';
import {
    applyThemeString,
    saveCustomTheme,
    setColorSchemePreview,
    setModeThemeSelection,
    useColorSchemeState,
} from '../../theme';
import { ColorBarPicker } from './ColorPickerPopover';
import styles from './ColorSchemeControls.module.css';

import type { Theme } from '@clowdy/constants';

const LIGHT_BASE_SWATCHES = ['#f8f7f5', '#ffffff', '#f4f6f9', '#f4f7f4', '#faf5f6', '#efece7', '#eef2f6', '#f5f3f9'];
const DARK_BASE_SWATCHES = ['#242526', '#111214', '#14151a', '#121824', '#141d18', '#1c1622', '#1d1916', '#18181b'];
const ACCENT_SWATCHES = ['#d97348', '#5e6ad2', '#4f83f3', '#3f8a5c', '#d44d7a', '#a975f7', '#d9962b', '#e05a4f'];

function presetLabel(preset: ColorSchemePreset): string {
    return preset.id === DEFAULT_PRESET_ID ? m.desktop_color_scheme_preset_default() : preset.label;
}

function ThemeBadge({ config }: { config: ColorSchemeConfig }) {
    const bg = config.base;
    const fg = pickReadableForeground(bg);

    return (
        <span className={styles.themeBadge} style={{ backgroundColor: bg, color: fg }} aria-hidden="true">
            <span className={styles.themeBadgeDot} style={{ backgroundColor: config.accent }} />
            Aa
        </span>
    );
}

interface ThemeSelectOption {
    id: string;
    label: string;
    config: ColorSchemeConfig;
}

export interface ColorSchemeControlsProps {
    theme: Theme;
}

/**
 * Color scheme controls inside Settings -> Appearance -> Theme.
 * One custom Light theme and one custom Dark theme sync to the account while each device chooses its active preset or custom theme.
 */
export function ColorSchemeControls({ theme }: ColorSchemeControlsProps) {
    const schemeState = useColorSchemeState();
    const [editingMode, setEditingMode] = useState<ThemeMode | null>(null);
    const [pasteTarget, setPasteTarget] = useState<ThemeMode | null>(null);
    const [pasteDraft, setPasteDraft] = useState('');
    const lightRowAnchorRef = useRef<HTMLDivElement>(null);
    const darkRowAnchorRef = useRef<HTMLDivElement>(null);
    const supportsMaterial = window.desktop?.material === true;

    const activeEditingMode: ThemeMode | null =
        editingMode && (theme === 'system' || theme === editingMode) ? editingMode : null;
    const editingConfig = activeEditingMode ? resolveModeConfig(schemeState, activeEditingMode) : null;

    // While editing the inactive mode in System mode, temporarily force that mode so edits are visible live.
    useEffect(() => {
        if (!activeEditingMode || !editingConfig) {
            setColorSchemePreview(null);
            return;
        }
        const naturalDark =
            theme === 'dark' || (theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
        const naturalMode: ThemeMode = naturalDark ? 'dark' : 'light';
        if (activeEditingMode !== naturalMode) {
            setColorSchemePreview({ mode: activeEditingMode, config: editingConfig, forceMode: true });
        } else {
            setColorSchemePreview(null);
        }
    }, [activeEditingMode, editingConfig, theme]);

    useEffect(() => () => setColorSchemePreview(null), []);

    const toggleEdit = (mode: ThemeMode) => {
        setEditingMode(prev => (prev === mode ? null : mode));
    };

    const commitEdit = (nextConfig: ColorSchemeConfig) => {
        if (!activeEditingMode) return;
        saveCustomTheme(activeEditingMode, nextConfig, { select: true });
    };

    const applyPastedIntoRow = (raw: string): boolean => {
        const applied = applyThemeString(raw);
        if (!applied) {
            toast.error({ message: m.desktop_color_scheme_paste_invalid() });
            return false;
        }
        toast.success({
            message:
                applied.mode === 'dark' ? m.desktop_color_scheme_pasted_dark() : m.desktop_color_scheme_pasted_light(),
        });
        return true;
    };

    const triggerClipboardPaste = async (target: ThemeMode) => {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
            try {
                const clip = await navigator.clipboard.readText();
                if (clip.trim()) {
                    applyPastedIntoRow(clip);
                    return;
                }
            } catch {
                // Fall back to the manual paste popover when clipboard read is blocked.
            }
        }
        setPasteDraft('');
        setPasteTarget(target);
    };

    const renderModeRow = (mode: ThemeMode, title: string, description: string, searchId?: string) => {
        const activeId = resolveActiveId(schemeState, mode);
        const activeConfig = resolveModeConfig(schemeState, mode);
        const savedCustom = schemeState.customThemes[mode];
        const isEditing = activeEditingMode === mode;
        const modeTranslucency = resolveWindowTranslucency(schemeState, mode);
        const hasCustomTranslucency = activeId === CUSTOM_THEME_ID && activeConfig.translucency !== undefined;
        const refineLabel =
            activeId === CUSTOM_THEME_ID ? m.desktop_color_scheme_refine() : m.desktop_color_scheme_refine_as_custom();
        const baseSwatches = mode === 'dark' ? DARK_BASE_SWATCHES : LIGHT_BASE_SWATCHES;
        const items: ThemeSelectOption[] = [
            ...presetsForMode(mode).map(preset => ({
                id: preset.id,
                label: presetLabel(preset),
                config: preset.config,
            })),
            ...(savedCustom
                ? [{ id: CUSTOM_THEME_ID, label: m.desktop_color_scheme_preset_custom(), config: savedCustom }]
                : []),
        ];

        return (
            <Fragment key={mode}>
                <SettingsLayout.Row searchId={searchId} title={title} description={description}>
                    <div ref={mode === 'dark' ? darkRowAnchorRef : lightRowAnchorRef} className={styles.rowControls}>
                        <Select
                            aria-label={title}
                            size="sm"
                            variant="bordered"
                            triggerClassName={styles.selectTrigger}
                            selectedKey={activeId}
                            onSelectionChange={(key: unknown) => {
                                if (typeof key === 'string') {
                                    setModeThemeSelection(mode, key);
                                }
                            }}
                            items={items}
                        >
                            {item => (
                                <ListBoxItem id={item.id} textValue={item.label} className={styles.selectOption}>
                                    <span className={styles.optionItem}>
                                        <ThemeBadge config={item.config} />
                                        <span className={styles.optionLabel}>{item.label}</span>
                                    </span>
                                </ListBoxItem>
                            )}
                        </Select>

                        <Button
                            variant="filling"
                            color={isEditing ? 'primary' : undefined}
                            size="sm"
                            iconOnly
                            isPressed={isEditing}
                            aria-label={refineLabel}
                            tooltip={refineLabel}
                            aria-expanded={isEditing}
                            onPress={() => toggleEdit(mode)}
                        >
                            <PaintBucket />
                        </Button>

                        <MenuTrigger>
                            <Button
                                variant="filling"
                                size="sm"
                                iconOnly
                                aria-label={`${title} ${m.desktop_color_scheme_more()}`}
                            >
                                <More />
                            </Button>
                            <Popover placement="bottom end" width={180}>
                                <Menu
                                    aria-label={`${title} ${m.desktop_color_scheme_more()}`}
                                    size="sm"
                                    onAction={key => {
                                        if (key === 'copy') {
                                            copyWithFeedback(formatThemeString(activeConfig), () =>
                                                toast.success({ message: m.common_copied() })
                                            );
                                        } else if (key === 'paste') {
                                            void triggerClipboardPaste(mode);
                                        }
                                    }}
                                >
                                    <MenuItem id="copy" text={m.desktop_color_scheme_copy()} icon={<Copy />} />
                                    <MenuItem id="paste" text={m.desktop_color_scheme_paste()} icon={<Paste />} />
                                </Menu>
                            </Popover>
                        </MenuTrigger>
                    </div>
                </SettingsLayout.Row>

                {isEditing && (
                    <SettingsLayout.Block>
                        <div className={styles.editorRows}>
                            <div className={styles.editorRow}>
                                <Text variant="sm" className={styles.editorLabel}>
                                    {m.desktop_color_scheme_accent()}
                                </Text>
                                <div className={styles.editorControl}>
                                    <ColorBarPicker
                                        label={m.desktop_color_scheme_accent()}
                                        value={activeConfig.accent}
                                        quickSwatches={ACCENT_SWATCHES}
                                        onChange={accent => commitEdit({ ...activeConfig, accent })}
                                    />
                                </div>
                            </div>

                            <div className={styles.editorRow}>
                                <Text variant="sm" className={styles.editorLabel}>
                                    {m.desktop_color_scheme_background()}
                                </Text>
                                <div className={styles.editorControl}>
                                    <ColorBarPicker
                                        label={m.desktop_color_scheme_background()}
                                        value={activeConfig.base}
                                        quickSwatches={baseSwatches}
                                        onChange={base => commitEdit({ ...activeConfig, base })}
                                    />
                                </div>
                            </div>

                            <div className={styles.editorRow}>
                                <Text variant="sm" className={styles.editorLabel}>
                                    {m.desktop_color_scheme_contrast()}
                                </Text>
                                <div className={`${styles.editorControl} ${styles.sliderRow}`}>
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
                                            commitEdit({
                                                ...activeConfig,
                                                contrast: Number(event.currentTarget.value),
                                            })
                                        }
                                    />
                                    <Text variant="sm" color="secondary" className={styles.sliderValue}>
                                        {activeConfig.contrast}
                                    </Text>
                                </div>
                            </div>

                            {supportsMaterial && (
                                <div className={styles.editorRow}>
                                    <Text variant="sm" className={styles.editorLabel}>
                                        {m.desktop_window_translucency()}
                                    </Text>
                                    <div className={styles.editorActions}>
                                        {hasCustomTranslucency && (
                                            <Button
                                                variant="filling"
                                                size="sm"
                                                iconOnly
                                                aria-label={m.desktop_window_translucency_reset()}
                                                tooltip={m.desktop_window_translucency_reset()}
                                                onPress={() => {
                                                    const { translucency: _removed, ...rest } = activeConfig;
                                                    commitEdit(rest);
                                                }}
                                            >
                                                <Undo />
                                            </Button>
                                        )}
                                        <div className={`${styles.editorControl} ${styles.sliderRow}`}>
                                            <input
                                                type="range"
                                                min={0}
                                                max={100}
                                                step={1}
                                                value={modeTranslucency}
                                                aria-label={m.desktop_window_translucency()}
                                                className={styles.slider}
                                                style={{ '--slider-pct': `${modeTranslucency}%` } as CSSProperties}
                                                onChange={event =>
                                                    commitEdit({
                                                        ...activeConfig,
                                                        translucency: Number(event.currentTarget.value),
                                                    })
                                                }
                                            />
                                            <Text variant="sm" color="secondary" className={styles.sliderValue}>
                                                {modeTranslucency}%
                                            </Text>
                                        </div>
                                    </div>
                                </div>
                            )}
                        </div>
                    </SettingsLayout.Block>
                )}
            </Fragment>
        );
    };

    return (
        <>
            {theme === 'system' ? (
                <>
                    {renderModeRow(
                        'light',
                        m.desktop_light(),
                        m.desktop_color_scheme_light_description(),
                        'appearance.color-scheme'
                    )}
                    {renderModeRow('dark', m.desktop_dark(), m.desktop_color_scheme_dark_description())}
                </>
            ) : (
                renderModeRow(
                    theme,
                    m.desktop_color_scheme(),
                    m.desktop_color_scheme_description(),
                    'appearance.color-scheme'
                )
            )}

            <Popover
                triggerRef={pasteTarget === 'dark' ? darkRowAnchorRef : lightRowAnchorRef}
                isOpen={pasteTarget !== null}
                onOpenChange={open => {
                    if (!open) setPasteTarget(null);
                }}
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
                            if (applyPastedIntoRow(pasteDraft)) setPasteTarget(null);
                        }}
                    />
                    <Button
                        variant="filled"
                        color="primary"
                        size="sm"
                        onPress={() => {
                            if (applyPastedIntoRow(pasteDraft)) setPasteTarget(null);
                        }}
                    >
                        {m.desktop_color_scheme_apply()}
                    </Button>
                </div>
            </Popover>
        </>
    );
}
