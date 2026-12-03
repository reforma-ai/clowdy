import { Box } from '@clowdy/components/Box';
import { Card } from '@clowdy/components/Card';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { cn } from '@clowdy/lib';
import { useState } from 'react';

import { getTheme, setTheme } from '../../theme';
import { colors, setMascotAppearance, shapes, useMascotAppearance } from '../sidePanel/mascotAppearance';
import styles from './AppearancePage.module.css';
import { PanelOrderSettings } from './PanelOrderSettings';
import { ThemePreview } from './ThemePreview';

import type { Theme } from '@clowdy/constants';

const THEME_CARDS: ReadonlyArray<{ id: Theme; label: string }> = [
    { id: 'light', label: 'Light' },
    { id: 'dark', label: 'Dark' },
    { id: 'system', label: 'System' },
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
    const [theme, setThemeState] = useState(getTheme);
    const mascot = useMascotAppearance();

    return (
        <SettingsLayout.Page description="How Clowdy looks on this computer">
            <SettingsLayout.Section title="Theme">
                <SettingsLayout.Card>
                    <SettingsLayout.Row title="Color theme" description="Choose your preferred color theme">
                        <Box direction="row" gap="lg" role="group" aria-label="Theme">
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
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <SettingsLayout.Section title="Mascot">
                <SettingsLayout.Card>
                    <SettingsLayout.Row title="Shape">
                        <div className={styles.choices} role="group" aria-label="Mascot shape">
                            {(Object.keys(shapes) as Array<keyof typeof shapes>).map(shape => (
                                <button
                                    key={shape}
                                    type="button"
                                    className={styles.choice}
                                    aria-label={shape}
                                    aria-pressed={mascot.shape === shape}
                                    onClick={() => setMascotAppearance({ ...mascot, shape })}
                                >
                                    <svg viewBox="0 0 100 100" aria-hidden="true">
                                        <path
                                            d={shapes[shape]}
                                            fill={colors[mascot.color] || 'var(--color-primary-a40)'}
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
                    <SettingsLayout.Row title="Color">
                        <div className={styles.choices} role="group" aria-label="Mascot color">
                            {(Object.keys(colors) as Array<keyof typeof colors>).map(color => (
                                <button
                                    key={color}
                                    type="button"
                                    className={styles.choice}
                                    aria-label={color}
                                    aria-pressed={mascot.color === color}
                                    onClick={() => setMascotAppearance({ ...mascot, color })}
                                >
                                    <span
                                        className={styles.swatch}
                                        style={{ background: colors[color] || 'var(--color-primary-a40)' }}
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
        <Box gap="md" align="start">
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
            </Card>
            <Text variant="sm">{label}</Text>
        </Box>
    );
}
