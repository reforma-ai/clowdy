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
            <SettingsLayout.Section title={m.desktop_language()} searchId="appearance.language">
                <SettingsLayout.Card>
                    <SettingsLayout.Row title={m.desktop_language()} description={m.desktop_language_description()}>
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
                <svg viewBox="0 0 60 42" fill="none">
                    <rect
                        x="17"
                        y="4.5"
                        width="26"
                        height="11"
                        rx="2.5"
                        fill="var(--color-primary-muted-light)"
                        stroke="var(--color-primary)"
                        strokeWidth="1.15"
                    />
                    <line
                        x1="23"
                        y1="10"
                        x2="37"
                        y2="10"
                        stroke="var(--color-primary)"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                    />
                    <path
                        d="M30 15.5V21M16 26.5V21H44V26.5M14 24.5L16 26.8L18 24.5M42 24.5L44 26.8L46 24.5"
                        stroke="var(--color-secondary-content)"
                        strokeWidth="1"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        opacity="0.65"
                    />
                    <rect
                        x="6"
                        y="28"
                        width="20"
                        height="10"
                        rx="2.5"
                        fill="var(--color-surface)"
                        stroke="var(--color-secondary-border)"
                        strokeWidth="1.15"
                    />
                    <line
                        x1="11"
                        y1="33"
                        x2="21"
                        y2="33"
                        stroke="var(--color-secondary-content)"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        opacity="0.55"
                    />
                    <rect
                        x="34"
                        y="28"
                        width="20"
                        height="10"
                        rx="2.5"
                        fill="var(--color-surface)"
                        stroke="var(--color-secondary-border)"
                        strokeWidth="1.15"
                    />
                    <line
                        x1="39"
                        y1="33"
                        x2="49"
                        y2="33"
                        stroke="var(--color-secondary-content)"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        opacity="0.55"
                    />
                </svg>
            ) : (
                <svg viewBox="0 0 60 42" fill="none">
                    <path
                        d="M17.4 5.4C25 4.4 34.4 5 42.6 4.8C43.3 8.1 42.8 11.8 42.4 15.2C34.5 16 25.5 15.3 17.1 15.6C16.6 12.1 16.9 8.4 17.4 5.4Z"
                        fill="var(--color-primary-muted-light)"
                        stroke="var(--color-primary)"
                        strokeWidth="1.15"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                    />
                    <path
                        d="M18.2 4.8C26.2 5.5 35 4.5 43 5.3"
                        stroke="var(--color-primary)"
                        strokeWidth="0.7"
                        strokeLinecap="round"
                        opacity="0.55"
                    />
                    <path
                        d="M23 10.4Q30 9.1 37 10.3"
                        stroke="var(--color-primary)"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                    />
                    <path
                        d="M29.6 15.8C28.1 21 20.5 20.3 16.4 26.6M30.6 15.8C32.3 21.1 39.8 20.1 43.8 26.6M14.1 24.2L16.2 26.9L18.7 24.9M41.4 24.8L43.9 26.9L46 24.1"
                        stroke="var(--color-secondary-content)"
                        strokeWidth="1.05"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        opacity="0.7"
                    />
                    <path
                        d="M6.4 28.5C12.5 27.6 19.5 28.3 25.8 28C26.3 31.2 25.9 34.7 25.5 37.7C19.2 38.4 12.6 37.7 6.2 38C5.7 34.9 6 31.4 6.4 28.5Z"
                        fill="var(--color-surface)"
                        stroke="var(--color-secondary-border)"
                        strokeWidth="1.15"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                    />
                    <path
                        d="M11 33.4Q16 32.1 21 33.1"
                        stroke="var(--color-secondary-content)"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        opacity="0.55"
                    />
                    <path
                        d="M34.3 28.2C40.5 28.8 47.2 27.7 53.7 28.4C54.2 31.4 53.6 34.9 53.4 37.9C47.3 37.4 40.5 38.3 34.1 37.7C33.7 34.7 34 31.3 34.3 28.2Z"
                        fill="var(--color-surface)"
                        stroke="var(--color-secondary-border)"
                        strokeWidth="1.15"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                    />
                    <path
                        d="M39 32.9Q44 34 49 32.8"
                        stroke="var(--color-secondary-content)"
                        strokeWidth="1.5"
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
    isActive,
    onSelect,
    children,
}: {
    label: string;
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
                className={styles.themeCard}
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
