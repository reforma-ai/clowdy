import { Button } from '@clowdy/components/Button';
import { CopyButton, copyWithFeedback } from '@clowdy/components/CopyButton';
import { Input } from '@clowdy/components/Input';
import { ListBoxItem, Menu, MenuItem, MenuSeparator, MenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Copy, More, Paste, Plus, Trash } from '@clowdy/icons/14';
import { type CSSProperties, useEffect, useRef, useState } from 'react';

import { pickReadableForeground } from '../../colorMath';
import {
    type ColorSchemeConfig,
    type CustomTheme,
    customThemesForMode,
    defaultSidebarConfig,
    findCustomTheme,
    formatThemeString,
    nextUniqueThemeName,
    parseThemeString,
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

interface EditorDraft {
    /** Existing custom theme ID when editing one, or undefined when creating a new custom theme. */
    id?: string;
    mode: ThemeMode;
    name: string;
    config: ColorSchemeConfig;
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
 * Keeps active per-mode selection local to the device while syncing saved custom themes to the user's account.
 */
export function ColorSchemeControls({ theme }: ColorSchemeControlsProps) {
    const schemeState = useColorSchemeState();
    const [draft, setDraft] = useState<EditorDraft | null>(null);
    const [pasteTarget, setPasteTarget] = useState<'editor' | ThemeMode | null>(null);
    const [pasteDraft, setPasteDraft] = useState('');
    const editorPasteButtonRef = useRef<HTMLButtonElement>(null);
    const lightRowAnchorRef = useRef<HTMLDivElement>(null);
    const darkRowAnchorRef = useRef<HTMLDivElement>(null);

    // Drive live preview across the entire app while editing; revert cleanly on Cancel, Save, or unmount.
    useEffect(() => {
        if (!draft) {
            setColorSchemePreview(null);
            return;
        }
        const naturalDark =
            theme === 'dark' || (theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
        const naturalMode: ThemeMode = naturalDark ? 'dark' : 'light';
        setColorSchemePreview({
            mode: draft.mode,
            config: draft.config,
            forceMode: draft.mode !== naturalMode,
        });
    }, [draft, theme]);

    useEffect(() => () => setColorSchemePreview(null), []);

    const openEdit = (mode: ThemeMode) => {
        const activeId = resolveActiveId(schemeState, mode);
        const existingCustom = findCustomTheme(schemeState.customThemes, activeId, mode);
        if (existingCustom) {
            setDraft({
                id: existingCustom.id,
                mode,
                name: existingCustom.name,
                config: {
                    ...existingCustom.config,
                    ...(existingCustom.config.sidebar && { sidebar: { ...existingCustom.config.sidebar } }),
                },
            });
            return;
        }

        const baseConfig = resolveModeConfig(schemeState, mode);
        setDraft({
            mode,
            name: nextUniqueThemeName(defaultCustomName(mode), schemeState.customThemes, mode),
            config: {
                ...baseConfig,
                ...(baseConfig.sidebar && { sidebar: { ...baseConfig.sidebar } }),
            },
        });
    };

    const openCreate = (mode: ThemeMode) => {
        const baseConfig = resolveModeConfig(schemeState, mode);
        setDraft({
            mode,
            name: nextUniqueThemeName(defaultCustomName(mode), schemeState.customThemes, mode),
            config: {
                ...baseConfig,
                ...(baseConfig.sidebar && { sidebar: { ...baseConfig.sidebar } }),
            },
        });
    };

    const handleSave = () => {
        if (!draft) return;
        const saved = saveCustomTheme(
            {
                id: draft.id,
                name: draft.name,
                mode: draft.mode,
                config: draft.config,
            },
            { select: true }
        );
        if (saved) setDraft(null);
    };

    const handleCancel = () => {
        setDraft(null);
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

    const applyPastedIntoEditor = (raw: string): boolean => {
        const parsed = parseThemeString(raw);
        if (!parsed || !draft) {
            toast.error({ message: m.desktop_color_scheme_paste_invalid() });
            return false;
        }
        // If pasting a theme of the opposite mode while editing an existing saved theme, detach `id`
        // so saving creates a new theme for the pasted mode instead of moving the original theme.
        const modeChanged = parsed.inferredMode !== draft.mode;
        setDraft({
            ...draft,
            id: modeChanged ? undefined : draft.id,
            mode: parsed.inferredMode,
            name:
                parsed.name ??
                (modeChanged
                    ? nextUniqueThemeName(
                          defaultCustomName(parsed.inferredMode),
                          schemeState.customThemes,
                          parsed.inferredMode
                      )
                    : draft.name),
            config: parsed.config,
        });
        toast.success({
            message:
                parsed.inferredMode === 'dark'
                    ? m.desktop_color_scheme_pasted_dark()
                    : m.desktop_color_scheme_pasted_light(),
        });
        return true;
    };

    const triggerClipboardPaste = async (target: 'editor' | ThemeMode) => {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
            try {
                const clip = await navigator.clipboard.readText();
                if (clip.trim()) {
                    if (target === 'editor') applyPastedIntoEditor(clip);
                    else applyPastedIntoRow(clip);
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
                                      onAction: () => openCreate(mode),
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
                        size="sm"
                        isDisabled={!activeCustom && !allowCreate}
                        onPress={() => openEdit(mode)}
                    >
                        {m.desktop_color_scheme_edit()}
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
                                        if (draft?.id === activeCustom.id) setDraft(null);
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

    const baseSwatches = draft?.mode === 'dark' ? DARK_BASE_SWATCHES : LIGHT_BASE_SWATCHES;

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

            {draft && (
                <SettingsLayout.Block>
                    <div className={styles.editor}>
                        <div className={styles.editorHeader}>
                            <Text variant="sm" weight="medium">
                                {m.desktop_color_scheme_edit_title({
                                    name: draft.name.trim() || defaultCustomName(draft.mode),
                                })}
                            </Text>
                            <Text variant="sm" color="secondary">
                                {m.desktop_color_scheme_edit_description()}
                            </Text>
                        </div>

                        <div className={styles.editorRows}>
                            <div className={styles.editorRow}>
                                <Text variant="sm" className={styles.editorLabel}>
                                    {m.desktop_color_scheme_name()}
                                </Text>
                                <div className={`${styles.editorControl} ${styles.nameControl}`}>
                                    <ThemeBadge config={draft.config} />
                                    <Input
                                        type="text"
                                        size="sm"
                                        className={styles.nameInput}
                                        aria-label={m.desktop_color_scheme_name()}
                                        value={draft.name}
                                        onChange={name => setDraft({ ...draft, name })}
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
                                        value={draft.config.accent}
                                        quickSwatches={ACCENT_SWATCHES}
                                        onChange={accent => setDraft({ ...draft, config: { ...draft.config, accent } })}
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
                                        value={draft.config.base}
                                        quickSwatches={baseSwatches}
                                        onChange={base => setDraft({ ...draft, config: { ...draft.config, base } })}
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
                                        value={draft.config.contrast}
                                        aria-label={m.desktop_color_scheme_contrast()}
                                        className={styles.slider}
                                        style={{ '--slider-pct': `${draft.config.contrast}%` } as CSSProperties}
                                        onChange={event =>
                                            setDraft({
                                                ...draft,
                                                config: {
                                                    ...draft.config,
                                                    contrast: Number(event.currentTarget.value),
                                                },
                                            })
                                        }
                                    />
                                    <Text variant="sm" color="secondary" className={styles.sliderValue}>
                                        {draft.config.contrast}
                                    </Text>
                                </div>
                            </div>

                            <div className={styles.editorDivider} />

                            <div className={styles.editorRow}>
                                <Text variant="sm" className={styles.editorLabel}>
                                    {m.desktop_color_scheme_separate_sidebar()}
                                </Text>
                                <div className={`${styles.editorControl} ${styles.editorSwitchControl}`}>
                                    <Switch
                                        aria-label={m.desktop_color_scheme_separate_sidebar()}
                                        isSelected={Boolean(draft.config.sidebar)}
                                        onChange={enabled =>
                                            setDraft({
                                                ...draft,
                                                config: {
                                                    ...draft.config,
                                                    sidebar: enabled
                                                        ? (draft.config.sidebar ??
                                                          defaultSidebarConfig(draft.config, draft.mode))
                                                        : undefined,
                                                },
                                            })
                                        }
                                    />
                                </div>
                            </div>

                            {draft.config.sidebar && (
                                <>
                                    <div className={styles.editorRow}>
                                        <Text variant="sm" className={styles.editorLabel}>
                                            {m.desktop_color_scheme_sidebar_accent()}
                                        </Text>
                                        <div className={styles.editorControl}>
                                            <ColorBarPicker
                                                label={m.desktop_color_scheme_sidebar_accent()}
                                                value={draft.config.sidebar.accent}
                                                quickSwatches={ACCENT_SWATCHES}
                                                onChange={accent =>
                                                    setDraft({
                                                        ...draft,
                                                        config: {
                                                            ...draft.config,
                                                            sidebar: { ...draft.config.sidebar!, accent },
                                                        },
                                                    })
                                                }
                                            />
                                        </div>
                                    </div>

                                    <div className={styles.editorRow}>
                                        <Text variant="sm" className={styles.editorLabel}>
                                            {m.desktop_color_scheme_sidebar_background()}
                                        </Text>
                                        <div className={styles.editorControl}>
                                            <ColorBarPicker
                                                label={m.desktop_color_scheme_sidebar_background()}
                                                value={draft.config.sidebar.base}
                                                quickSwatches={
                                                    draft.mode === 'dark' ? DARK_BASE_SWATCHES : LIGHT_BASE_SWATCHES
                                                }
                                                onChange={base =>
                                                    setDraft({
                                                        ...draft,
                                                        config: {
                                                            ...draft.config,
                                                            sidebar: { ...draft.config.sidebar!, base },
                                                        },
                                                    })
                                                }
                                            />
                                        </div>
                                    </div>

                                    <div className={styles.editorRow}>
                                        <Text variant="sm" className={styles.editorLabel}>
                                            {m.desktop_color_scheme_sidebar_contrast()}
                                        </Text>
                                        <div className={`${styles.editorControl} ${styles.sliderRow}`}>
                                            <input
                                                type="range"
                                                min={0}
                                                max={100}
                                                step={1}
                                                value={draft.config.sidebar.contrast}
                                                aria-label={m.desktop_color_scheme_sidebar_contrast()}
                                                className={styles.slider}
                                                style={
                                                    {
                                                        '--slider-pct': `${draft.config.sidebar.contrast}%`,
                                                    } as CSSProperties
                                                }
                                                onChange={event =>
                                                    setDraft({
                                                        ...draft,
                                                        config: {
                                                            ...draft.config,
                                                            sidebar: {
                                                                ...draft.config.sidebar!,
                                                                contrast: Number(event.currentTarget.value),
                                                            },
                                                        },
                                                    })
                                                }
                                            />
                                            <Text variant="sm" color="secondary" className={styles.sliderValue}>
                                                {draft.config.sidebar.contrast}
                                            </Text>
                                        </div>
                                    </div>
                                </>
                            )}
                        </div>

                        <div className={styles.editorFooter}>
                            <div className={styles.footerGroup}>
                                <CopyButton variant="filled" size="sm" value={formatThemeString(draft.config)}>
                                    {m.desktop_color_scheme_copy()}
                                </CopyButton>
                                <Button
                                    ref={editorPasteButtonRef}
                                    variant="filled"
                                    size="sm"
                                    onPress={() => {
                                        void triggerClipboardPaste('editor');
                                    }}
                                >
                                    <Paste />
                                    {m.desktop_color_scheme_paste()}
                                </Button>
                            </div>
                            <div className={styles.footerGroup}>
                                <Button variant="bordered" size="sm" onPress={handleCancel}>
                                    {m.desktop_color_scheme_cancel()}
                                </Button>
                                <Button variant="filled" color="primary" size="sm" onPress={handleSave}>
                                    {m.desktop_color_scheme_save()}
                                </Button>
                            </div>
                        </div>
                    </div>
                </SettingsLayout.Block>
            )}

            <Popover
                triggerRef={
                    pasteTarget === 'editor'
                        ? editorPasteButtonRef
                        : pasteTarget === 'dark'
                          ? darkRowAnchorRef
                          : lightRowAnchorRef
                }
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
                            const ok =
                                pasteTarget === 'editor'
                                    ? applyPastedIntoEditor(pasteDraft)
                                    : applyPastedIntoRow(pasteDraft);
                            if (ok) setPasteTarget(null);
                        }}
                    />
                    <Button
                        variant="filled"
                        color="primary"
                        size="sm"
                        onPress={() => {
                            const ok =
                                pasteTarget === 'editor'
                                    ? applyPastedIntoEditor(pasteDraft)
                                    : applyPastedIntoRow(pasteDraft);
                            if (ok) setPasteTarget(null);
                        }}
                    >
                        {m.desktop_color_scheme_apply()}
                    </Button>
                </div>
            </Popover>
        </>
    );
}
