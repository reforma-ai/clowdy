import { Box } from '@clowdy/components/Box';
import { Card } from '@clowdy/components/Card';
import { Text } from '@clowdy/components/Text';

import styles from './AppearancePicker.module.css';
import darkImage from './theme-dark.png';
import lightImage from './theme-light.png';

import type { Appearance } from './appearance';

const THEMES: { id: Appearance; label: string }[] = [
    { id: 'light', label: 'Light' },
    { id: 'dark', label: 'Dark' },
    { id: 'system', label: 'System' },
];

function ThemeCard({ theme, isActive, onSelect }: { theme: Appearance; isActive: boolean; onSelect: () => void }) {
    return (
        <Box gap="md" align="start">
            <Card
                variant="bordered"
                size="sm"
                isActive={isActive}
                hoverable
                className={styles.themeCard}
                role="button"
                tabIndex={0}
                aria-label={THEMES.find(t => t.id === theme)!.label}
                aria-pressed={isActive}
                onClick={onSelect}
                onKeyDown={event => {
                    if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        onSelect();
                    }
                }}
            >
                <div className={styles.imageWrapper}>
                    {theme === 'system' ? (
                        <div className={styles.systemCombo}>
                            <div className={styles.systemLight}>
                                <img src={lightImage} alt="" className={styles.themeImage} draggable={false} />
                            </div>
                            <div className={styles.systemDark}>
                                <img src={darkImage} alt="" className={styles.themeImage} draggable={false} />
                            </div>
                        </div>
                    ) : (
                        <img
                            src={theme === 'light' ? lightImage : darkImage}
                            alt=""
                            className={styles.themeImage}
                            draggable={false}
                        />
                    )}
                </div>
            </Card>
            <Text variant="sm">{THEMES.find(t => t.id === theme)!.label}</Text>
        </Box>
    );
}

export function AppearancePicker({ theme, setTheme }: { theme: Appearance; setTheme: (theme: Appearance) => void }) {
    return (
        <Box direction="row" gap="lg" role="group" aria-label="Appearance">
            {THEMES.map(t => (
                <ThemeCard key={t.id} theme={t.id} isActive={theme === t.id} onSelect={() => setTheme(t.id)} />
            ))}
        </Box>
    );
}
