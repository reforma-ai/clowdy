import { Button } from '@clowdy/components/Button';
import { copyWithFeedback } from '@clowdy/components/CopyButton';
import { Input } from '@clowdy/components/Input';
import { ListBoxItem, Menu, MenuItem, MenuSeparator, MenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Copy, More, PaintBucket, Paste, Plus, Trash } from '@clowdy/icons/14';
import { type CSSProperties, useEffect, useRef, useState } from 'react';

import { pickReadableForeground } from '../../colorMath';
import {
    type ColorSchemeConfig,
    type CustomTheme,
    customThemesForMode,
    findCustomTheme,
    formatThemeString,
    nextUniqueThemeName,
    presetsForMode,
    resolveActiveId,
    resolveModeConfig,
    type ThemeMode,
} from '../../colorScheme';
import {
    applyThemeString,
    canAddCustomTheme,
    deleteCustomTheme,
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
        default:
            return id;
    }
}

function defaultCustomName(mode: ThemeMode): string {
    return mode === 'dark'
        ? m.desktop_color_scheme_default_custom_dark()
        : m.desktop_color_scheme_default_custom_light();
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
 * Linear-style color scheme controls inside Settings -> Appearance -> Theme.
 * Applies and saves edits immediately; active per-mode selection stays device-local while custom themes sync to the account.
 */
export function ColorSchemeControls({ theme }: ColorSchemeControlsProps) {
    const schemeState = useColorSchemeState();
    const [editingMode, setEditingMode] = useState<ThemeMode | null>(null);
    const [nameInput, setNameInput] = useState('');
    const [pasteTarget, setPasteTarget] = useState<ThemeMode | null>(null);
    const [pasteDraft, setPasteDraft] = useState('');
    const lightRowAnchorRef = useRef<HTMLDivElement>(null);
    const darkRowAnchorRef = useRef<HTMLDivElement>(null);

    const activeEditingMode: ThemeMode | null =
        editingMode && (theme === 'system' || theme === editingMode) ? editingMode : null;
    const editingActiveId = activeEditingMode ? resolveActiveId(schemeState, activeEditingMode) : null;
    const editingCustom =
        activeEditingMode && editingActiveId
            ? findCustomTheme(schemeState.customThemes, editingActiveId, activeEditingMode)
            : undefined;
    const editingConfig = activeEditingMode ? resolveModeConfig(schemeState, activeEditingMode) : null;
    const suggestedNewName = activeEditingMode
        ? nextUniqueThemeName(defaultCustomName(activeEditingMode), schemeState.customThemes, activeEditingMode)
        : '';

    // Keep the Theme name input synced when opening/switching modes or selecting another theme.
    const syncedName = editingCustom ? editingCustom.name : suggestedNewName;
    const editingTargetKey = activeEditingMode ? `${activeEditingMode}:${editingCustom?.id ?? 'preset'}` : '';
    const lastTargetKeyRef = useRef('');
    useEffect(() => {
        if (lastTargetKeyRef.current !== editingTargetKey) {
            lastTargetKeyRef.current = editingTargetKey;
            setNameInput(syncedName);
        }
    }, [editingTargetKey, syncedName]);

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

    const createAndEdit = (mode: ThemeMode) => {
        const baseConfig = resolveModeConfig(schemeState, mode);
        const name = nextUniqueThemeName(defaultCustomName(mode), schemeState.customThemes, mode);
        const saved = saveCustomTheme({ name, mode, config: { ...baseConfig } }, { select: true });
        if (saved) setEditingMode(mode);
    };

    const commitEdit = (patch: { name?: string; config?: ColorSchemeConfig }) => {
        if (!activeEditingMode || !editingConfig) return;
        const nextConfig = patch.config ?? editingConfig;
        const rawName = patch.name ?? nameInput;
        const nextName = rawName.trim() || syncedName;
        saveCustomTheme(
            {
                id: editingCustom?.id,
                name: nextName,
                mode: activeEditingMode,
                config: nextConfig,
            },
            { select: true }
        );
    };

    const applyPastedIntoRow = (raw: string): boolean => {
        const applied = applyThemeString(raw, { defaultName: defaultCustomName });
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

    const allowCreate = canAddCustomTheme(schemeState);

    const renderModeRow = (mode: ThemeMode, title: string, description: string, searchId?: string) => {
        const activeId = resolveActiveId(schemeState, mode);
        const activeConfig = resolveModeConfig(schemeState, mode);
        const activeCustom: CustomTheme | undefined = findCustomTheme(schemeState.customThemes, activeId, mode);
        const presets = presetsForMode(mode);
        const customs = customThemesForMode(schemeState.customThemes, mode);
        const items: ThemeSelectOption[] = [
            ...presets.map(preset => ({ id: preset.id, label: presetLabel(preset.id), config: preset.config })),
            ...customs.map(custom => ({ id: custom.id, label: custom.name, config: custom.config })),
        ];

        return (
            <SettingsLayout.Row key={mode} searchId={searchId} title={title} description={description}>
                <div ref={mode === 'dark' ? darkRowAnchorRef : lightRowAnchorRef} className={styles.rowControls}>
                    <Select
                        aria-label={title}
                        size="sm"
                        variant="bordered"
                        className={styles.select}
                        triggerClassName={styles.selectTrigger}
                        selectedKey={activeId}
                        onSelectionChange={(key: unknown) => {
                            if (typeof key === 'string') {
                                setModeThemeSelection(mode, key);
                            }
                        }}
                        items={items}
                        action={
                            allowCreate
                                ? {
                                      text: m.desktop_color_scheme_create(),
                                      icon: <Plus />,
                                      onAction: () => createAndEdit(mode),
                                  }
                                : undefined
                        }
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
                        variant="filled"
                        color={activeEditingMode === mode ? 'primary' : undefined}
                        size="sm"
                        iconOnly
                        aria-label={m.desktop_color_scheme_edit()}
                        tooltip={m.desktop_color_scheme_edit()}
                        aria-expanded={activeEditingMode === mode}
                        isDisabled={!activeCustom && !allowCreate}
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
                                    } else if (key === 'duplicate' && activeCustom) {
                                        saveCustomTheme(
                                            {
                                                name: nextUniqueThemeName(
                                                    `${activeCustom.name} copy`,
                                                    schemeState.customThemes,
                                                    mode
                                                ),
                                                mode,
                                                config: activeCustom.config,
                                            },
                                            { select: true }
                                        );
                                    } else if (key === 'delete' && activeCustom) {
                                        if (activeEditingMode === mode) setEditingMode(null);
                                        deleteCustomTheme(activeCustom.id);
                                    }
                                }}
                            >
                                <MenuItem id="copy" text={m.desktop_color_scheme_copy()} icon={<Copy />} />
                                <MenuItem id="paste" text={m.desktop_color_scheme_paste()} icon={<Paste />} />
                                {activeCustom && <MenuSeparator />}
                                {activeCustom && allowCreate && (
                                    <MenuItem
                                        id="duplicate"
                                        text={m.desktop_color_scheme_duplicate()}
                                        icon={<Plus />}
                                    />
                                )}
                                {activeCustom && (
                                    <MenuItem
                                        id="delete"
                                        text={m.desktop_color_scheme_delete()}
                                        icon={<Trash />}
                                        isDanger
                                    />
                                )}
                            </Menu>
                        </Popover>
                    </MenuTrigger>
                </div>
            </SettingsLayout.Row>
        );
    };

    const baseSwatches = activeEditingMode === 'dark' ? DARK_BASE_SWATCHES : LIGHT_BASE_SWATCHES;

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

            {activeEditingMode && editingConfig && (
                <SettingsLayout.Block>
                    <div className={styles.editor}>
                        <div className={styles.editorHeader}>
                            <Text variant="sm" weight="medium">
                                {m.desktop_color_scheme_edit_title({
                                    name: nameInput.trim() || syncedName,
                                })}
                            </Text>
                        </div>

                        <div className={styles.editorRows}>
                            <div className={styles.editorRow}>
                                <Text variant="sm" className={styles.editorLabel}>
                                    {m.desktop_color_scheme_name()}
                                </Text>
                                <div className={`${styles.editorControl} ${styles.nameControl}`}>
                                    <ThemeBadge config={editingConfig} />
                                    <Input
                                        type="text"
                                        size="sm"
                                        className={styles.nameInput}
                                        aria-label={m.desktop_color_scheme_name()}
                                        value={nameInput}
                                        onChange={name => {
                                            setNameInput(name);
                                            if (name.trim()) commitEdit({ name });
                                        }}
                                        onBlur={() => {
                                            if (!nameInput.trim()) setNameInput(syncedName);
                                        }}
                                    />
                                </div>
                            </div>

                            <div className={styles.editorRow}>
                                <Text variant="sm" className={styles.editorLabel}>
                                    {m.desktop_color_scheme_accent()}
                                </Text>
                                <div className={styles.editorControl}>
                                    <ColorBarPicker
                                        label={m.desktop_color_scheme_accent()}
                                        value={editingConfig.accent}
                                        quickSwatches={ACCENT_SWATCHES}
                                        onChange={accent => commitEdit({ config: { ...editingConfig, accent } })}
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
                                        value={editingConfig.base}
                                        quickSwatches={baseSwatches}
                                        onChange={base => commitEdit({ config: { ...editingConfig, base } })}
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
                                        value={editingConfig.contrast}
                                        aria-label={m.desktop_color_scheme_contrast()}
                                        className={styles.slider}
                                        style={{ '--slider-pct': `${editingConfig.contrast}%` } as CSSProperties}
                                        onChange={event =>
                                            commitEdit({
                                                config: {
                                                    ...editingConfig,
                                                    contrast: Number(event.currentTarget.value),
                                                },
                                            })
                                        }
                                    />
                                    <Text variant="sm" color="secondary" className={styles.sliderValue}>
                                        {editingConfig.contrast}
                                    </Text>
                                </div>
                            </div>
                        </div>
                    </div>
                </SettingsLayout.Block>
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
