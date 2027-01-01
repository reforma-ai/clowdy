import { Box } from '@clowdy/components/Box';
import { Card } from '@clowdy/components/Card';
import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { getLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { cn } from '@clowdy/lib';
import { useState } from 'react';

import { isLocaleChoice } from '../../bridge/locale';
import { getLocaleChoice, setLocaleChoice } from '../../locale';
import { useOptionalRootStore } from '../../stores';
import { getTheme, setTheme } from '../../theme';
import { spaceSwitcher } from '../agents/spaceSwitcherPreference';
import { diagramStylePreference } from '../chats/diagramStylePreference';
import { colors, setMascotAppearance, shapes, useMascotAppearance } from '../sidePanel/mascotAppearance';
import { railLabels } from '../sidePanel/railLabelsPreference';
import styles from './AppearancePage.module.css';
import { ColorSchemeControls } from './ColorSchemeControls';
import { PanelOrderSettings } from './PanelOrderSettings';
import { ThemePreview } from './ThemePreview';

import type { Theme } from '@clowdy/constants';

const THEME_CARDS: ReadonlyArray<{ id: Theme; label: string }> = [
    {
        id: 'light',
        get label() {
            return m.desktop_light();
        },
    },
    {
        id: 'dark',
        get label() {
            return m.desktop_dark();
        },
    },
    {
        id: 'system',
        get label() {
            return m.desktop_system();
        },
    },
];

/** Changes the theme under a cross-fade when the browser can, and at once when it cannot or the person prefers less motion. */
function applyTheme(theme: Theme): void {
    const change = () => setTheme(theme);

    if (matchMedia('(prefers-reduced-motion: reduce)').matches || !('startViewTransition' in document)) {
        change();

        return;
    }

    try {
        document.startViewTransition(change);
    } catch {
        change();
    }
}

/** Settings > Appearance: the color theme, each choice with a picture of the app in it. */
export function AppearancePage() {
    const root = useOptionalRootStore();
    const [theme, setThemeState] = useState(getTheme);
    const mascot = useMascotAppearance();

    return (
        <SettingsLayout.Page description={m.desktop_appearance_description()}>
            <SettingsLayout.Section title={m.desktop_general()} searchId="appearance.general">
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        searchId="appearance.language"
                        title={m.desktop_language()}
                        description={m.desktop_language_description()}
                    >
                        <Select
                            aria-label={m.desktop_language()}
                            size="sm"
                            selectedKey={getLocaleChoice()}
                            onSelectionChange={(key: unknown) => {
                                if (isLocaleChoice(key)) {
                                    setLocaleChoice(key);
                                    if (root?.webAuth) {
                                        const auth = root.webAuth;
                                        void auth.request('profile', { preferredLocale: getLocale() }).catch(cause => {
                                            if (auth.statusOfError?.(cause) === 401) auth.onAccountChange();
                                        });
                                    }
                                }
                            }}
                            items={[
                                { id: 'system', label: m.desktop_language_system() },
                                { id: 'en', label: 'English' },
                                { id: 'es', label: 'Español' },
                                { id: 'ru', label: 'Русский' },
                            ]}
                        >
                            {item => (
                                <ListBoxItem id={item.id} textValue={item.label}>
                                    {item.label}
                                </ListBoxItem>
                            )}
                        </Select>
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <SettingsLayout.Section title={m.desktop_theme()} searchId="appearance.theme">
                <SettingsLayout.Card divided>
                    <SettingsLayout.Row
                        searchId="appearance.color-theme"
                        title={m.desktop_color_theme()}
                        description={m.desktop_preferred_theme()}
                    >
                        <Box direction="row" gap="lg" role="group" aria-label={m.desktop_theme()}>
                            {THEME_CARDS.map(({ id, label }) => (
                                <ThemeCard
                                    key={id}
                                    theme={id}
                                    label={label}
                                    isActive={theme === id}
                                    onSelect={() => {
                                        setThemeState(id);
                                        applyTheme(id);
                                    }}
                                />
                            ))}
                        </Box>
                    </SettingsLayout.Row>
                    <ColorSchemeControls theme={theme} />
                    <SettingsLayout.Row
                        searchId="appearance.diagram-style"
                        title={m.desktop_diagram_style()}
                        description={m.desktop_diagram_style_description()}
                    >
                        <Box direction="row" gap="lg" role="group" aria-label={m.desktop_diagram_style()}>
                            {(
                                [
                                    {
                                        style: 'classic',
                                        get label() {
                                            return m.desktop_diagram_style_classic();
                                        },
                                    },
                                    {
                                        style: 'handDrawn',
                                        get label() {
                                            return m.desktop_diagram_style_hand_drawn();
                                        },
                                    },
                                ] as const
                            ).map(({ style, label }) => (
                                <PreviewCard
                                    key={style}
                                    label={label}
                                    cardClassName={styles.diagramCard}
                                    isActive={diagramStylePreference.style === style}
                                    onSelect={() => diagramStylePreference.setStyle(style)}
                                >
                                    <DiagramPreview style={style} />
                                </PreviewCard>
                            ))}
                        </Box>
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        searchId="appearance.space-switcher"
                        title={m.desktop_settings_copy_space_switcher()}
                        description={m.desktop_switch_spaces()}
                    >
                        <Box
                            direction="row"
                            gap="lg"
                            role="group"
                            aria-label={m.desktop_settings_copy_space_switcher()}
                        >
                            {(
                                [
                                    {
                                        mode: 'tabs',
                                        get label() {
                                            return m.desktop_top_tabs();
                                        },
                                    },
                                    {
                                        mode: 'rail',
                                        get label() {
                                            return m.desktop_side_rail();
                                        },
                                    },
                                    {
                                        mode: 'selector',
                                        get label() {
                                            return m.desktop_paginator();
                                        },
                                    },
                                ] as const
                            ).map(({ mode, label }) => (
                                <PreviewCard
                                    key={mode}
                                    label={label}
                                    isActive={spaceSwitcher.mode === mode}
                                    onSelect={() => spaceSwitcher.setMode(mode)}
                                >
                                    <div className={styles.spacePreview} data-mode={mode} aria-hidden="true">
                                        {mode === 'tabs' && (
                                            <div className={styles.spaceTabs}>
                                                <i>A</i>
                                                <i>B</i>
                                                <i>C</i>
                                            </div>
                                        )}
                                        {mode === 'rail' && (
                                            <div className={styles.spaceRail}>
                                                <i>A</i>
                                                <i>B</i>
                                                <i>C</i>
                                            </div>
                                        )}
                                        <div className={styles.spaceSidebar}>
                                            {mode !== 'rail' ? (
                                                <div className={styles.spaceSelector}>
                                                    <i>A</i>
                                                    <span />
                                                    <b />
                                                </div>
                                            ) : (
                                                <div className={styles.spaceTitle} />
                                            )}
                                            <div className={styles.spaceLines}>
                                                <b />
                                                <b />
                                                <b />
                                            </div>
                                            {mode === 'selector' && (
                                                <div className={styles.spaceDots}>
                                                    <i />
                                                    <i />
                                                    <i />
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                </PreviewCard>
                            ))}
                        </Box>
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        searchId="appearance.side-rails"
                        title={m.desktop_side_rails()}
                        description={m.desktop_settings_copy_choose_how_icons_and_labels_appear_in_the_side_rails()}
                    >
                        <Box direction="row" gap="lg" role="group" aria-label={m.desktop_side_rails()}>
                            {[
                                { label: m.desktop_settings_rail_normal(), shown: true },
                                { label: m.desktop_settings_rail_compact(), shown: false },
                            ].map(({ label, shown }) => (
                                <PreviewCard
                                    key={String(shown)}
                                    label={label}
                                    isActive={railLabels.shown === shown}
                                    onSelect={() => railLabels.setShown(shown)}
                                >
                                    <div
                                        className={styles.modePreview}
                                        aria-hidden="true"
                                        data-compact={!shown || undefined}
                                    >
                                        <div className={styles.modeContent}>
                                            <i />
                                            <i />
                                            <i />
                                        </div>
                                        <div className={styles.modeRail}>
                                            <i />
                                            <i />
                                            <i />
                                        </div>
                                    </div>
                                </PreviewCard>
                            ))}
                        </Box>
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <SettingsLayout.Section title={m.desktop_settings_copy_mascot()} searchId="appearance.mascot">
                <SettingsLayout.Card divided>
                    <SettingsLayout.Row searchId="appearance.mascot-shape" title={m.desktop_settings_copy_shape()}>
                        <div
                            className={styles.choices}
                            role="group"
                            aria-label={m.desktop_settings_copy_mascot_shape()}
                        >
                            {(Object.keys(shapes) as Array<keyof typeof shapes>).map(shape => (
                                <button
                                    key={shape}
                                    type="button"
                                    className={styles.choice}
                                    aria-label={shape}
                                    aria-pressed={mascot.shape === shape}
                                    onClick={() => setMascotAppearance({ shape })}
                                >
                                    <svg viewBox="0 0 100 100" aria-hidden="true">
                                        <path
                                            d={shapes[shape]}
                                            fill={colors[mascot.color] || 'var(--mascot-default-fill)'}
                                        />
                                        <circle cx="40" cy="48" r="3" fill="#231a36" />
                                        <circle cx="60" cy="48" r="3" fill="#231a36" />
                                        <path
                                            d="M44 58q6 6 12 0"
                                            fill="none"
                                            stroke="#231a36"
                                            strokeWidth="3"
                                            strokeLinecap="round"
                                        />
                                    </svg>
                                </button>
                            ))}
                        </div>
                    </SettingsLayout.Row>
                    <SettingsLayout.Row searchId="appearance.mascot-color" title={m.desktop_settings_copy_color()}>
                        <div
                            className={styles.choices}
                            role="group"
                            aria-label={m.desktop_settings_copy_mascot_color()}
                        >
                            {(Object.keys(colors) as Array<keyof typeof colors>).map(color => (
                                <button
                                    key={color}
                                    type="button"
                                    className={styles.choice}
                                    aria-label={color}
                                    aria-pressed={mascot.color === color}
                                    onClick={() => setMascotAppearance({ color })}
                                >
                                    <span
                                        className={styles.swatch}
                                        style={{ background: colors[color] || 'var(--mascot-default-fill)' }}
                                    />
                                </button>
                            ))}
                        </div>
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <PanelOrderSettings />
        </SettingsLayout.Page>
    );
}

function DiagramPreview({ style }: { style: 'classic' | 'handDrawn' }) {
    return (
        <div className={styles.diagramPreview} aria-hidden="true">
            {style === 'classic' ? (
                <svg viewBox="0 0 58 34" fill="none">
                    <rect
                        x="17"
                        y="3.5"
                        width="24"
                        height="9.5"
                        rx="2.2"
                        fill="var(--color-primary-muted-light)"
                        stroke="var(--color-primary)"
                        strokeWidth="1.1"
                    />
                    <line
                        x1="22.5"
                        y1="8.25"
                        x2="35.5"
                        y2="8.25"
                        stroke="var(--color-primary)"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                    />
                    <path
                        d="M29 13V17M15 21V17H43V21M13.2 19.2L15 21.2L16.8 19.2M41.2 19.2L43 21.2L44.8 19.2"
                        stroke="var(--color-secondary-content)"
                        strokeWidth="1"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        opacity="0.65"
                    />
                    <rect
                        x="5.5"
                        y="22"
                        width="19"
                        height="8.5"
                        rx="2.2"
                        fill="var(--color-surface)"
                        stroke="var(--color-secondary-border)"
                        strokeWidth="1.1"
                    />
                    <line
                        x1="10"
                        y1="26.25"
                        x2="20"
                        y2="26.25"
                        stroke="var(--color-secondary-content)"
                        strokeWidth="1.4"
                        strokeLinecap="round"
                        opacity="0.55"
                    />
                    <rect
                        x="33.5"
                        y="22"
                        width="19"
                        height="8.5"
                        rx="2.2"
                        fill="var(--color-surface)"
                        stroke="var(--color-secondary-border)"
                        strokeWidth="1.1"
                    />
                    <line
                        x1="38"
                        y1="26.25"
                        x2="48"
                        y2="26.25"
                        stroke="var(--color-secondary-content)"
                        strokeWidth="1.4"
                        strokeLinecap="round"
                        opacity="0.55"
                    />
                </svg>
            ) : (
                <svg viewBox="0 0 58 34" fill="none">
                    <path
                        d="M17.4 4.1C24.5 3.3 33.4 3.8 40.7 3.7C41.2 6.5 40.9 9.8 40.5 12.7C33.2 13.3 24.8 12.8 17.1 13C16.7 10 16.9 6.8 17.4 4.1Z"
                        fill="var(--color-primary-muted-light)"
                        stroke="var(--color-primary)"
                        strokeWidth="1.1"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                    />
                    <path
                        d="M18.1 3.7C25.5 4.3 33.8 3.5 41 4.1"
                        stroke="var(--color-primary)"
                        strokeWidth="0.7"
                        strokeLinecap="round"
                        opacity="0.55"
                    />
                    <path
                        d="M22.5 8.5Q29 7.5 35.5 8.4"
                        stroke="var(--color-primary)"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                    />
                    <path
                        d="M28.6 13.2C27.2 17.3 19.6 16.8 15.4 21M29.5 13.2C31.1 17.4 38.6 16.6 42.7 21M13.3 19L15.2 21.3L17.4 19.5M40.6 19.5L42.8 21.3L44.7 18.9"
                        stroke="var(--color-secondary-content)"
                        strokeWidth="1"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        opacity="0.7"
                    />
                    <path
                        d="M5.8 22.4C11.8 21.7 18.5 22.3 24.3 22C24.7 24.7 24.4 27.8 24 30.3C18.1 30.8 11.8 30.2 5.6 30.5C5.2 27.9 5.5 24.9 5.8 22.4Z"
                        fill="var(--color-surface)"
                        stroke="var(--color-secondary-border)"
                        strokeWidth="1.1"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                    />
                    <path
                        d="M10 26.5Q15 25.5 20 26.3"
                        stroke="var(--color-secondary-content)"
                        strokeWidth="1.4"
                        strokeLinecap="round"
                        opacity="0.55"
                    />
                    <path
                        d="M33.8 22.2C39.8 22.7 46.2 21.8 52.3 22.3C52.7 24.8 52.2 27.9 52 30.4C46.2 30 39.8 30.7 33.6 30.2C33.3 27.7 33.5 24.8 33.8 22.2Z"
                        fill="var(--color-surface)"
                        stroke="var(--color-secondary-border)"
                        strokeWidth="1.1"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                    />
                    <path
                        d="M38 26.1Q43 27 48 26"
                        stroke="var(--color-secondary-content)"
                        strokeWidth="1.4"
                        strokeLinecap="round"
                        opacity="0.55"
                    />
                </svg>
            )}
        </div>
    );
}

function ThemeCard({
    theme,
    label,
    isActive,
    onSelect,
}: {
    theme: Theme;
    label: string;
    isActive: boolean;
    onSelect: () => void;
}) {
    return (
        <PreviewCard label={label} isActive={isActive} onSelect={onSelect}>
            <div className={cn(styles.preview, theme === 'system' && styles.system)}>
                {theme === 'system' ? (
                    <>
                        <div className={styles.systemLight}>
                            <ThemePreview theme="light" />
                        </div>
                        <div className={styles.systemDark}>
                            <ThemePreview theme="dark" />
                        </div>
                    </>
                ) : (
                    <ThemePreview theme={theme} />
                )}
            </div>
        </PreviewCard>
    );
}

function PreviewCard({
    label,
    cardClassName,
    isActive,
    onSelect,
    children,
}: {
    label: string;
    cardClassName?: string;
    isActive: boolean;
    onSelect: () => void;
    children: React.ReactNode;
}) {
    return (
        <Box gap="md" align="center">
            <Card
                variant="bordered"
                size="sm"
                isActive={isActive}
                hoverable
                className={cn(styles.themeCard, cardClassName)}
                data-active={isActive || undefined}
                role="button"
                tabIndex={0}
                aria-pressed={isActive}
                aria-label={label}
                onClick={onSelect}
                onKeyDown={event => {
                    if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        onSelect();
                    }
                }}
            >
                {children}
            </Card>
            <Text variant="sm" align="center">
                {label}
            </Text>
        </Box>
    );
}
