import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';

import { PathText } from '../../../shared/PathText';
import styles from './ConfigPathLink.module.css';

export interface ConfigPathLinkProps {
    path: string;
    label: string;
    isPending?: boolean;
    onPress: () => void;
}

/** Inline clickable config file path with underline link hover styling. */
export function ConfigPathLink({ path, label, isPending, onPress }: ConfigPathLinkProps) {
    return (
        <Text as="span" variant="xs" className={styles.source}>
            <Button
                variant="inline"
                color="secondary"
                truncate
                isPending={isPending}
                spinnerPlacement="end"
                className={styles.pathButton}
                contentClassName={styles.pathContent}
                aria-label={label}
                onPress={onPress}
            >
                <PathText path={path} variant="xs" color="inherit" className={styles.pathText} />
            </Button>
        </Text>
    );
}
