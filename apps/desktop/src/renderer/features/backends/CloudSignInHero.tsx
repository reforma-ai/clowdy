import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import { Cloud } from '@clowdy/icons/14';

import styles from './Backends.module.css';
import { SignInWaiting } from './SignInWaiting';

export interface CloudSignInHeroProps {
    title: string;
    description: string;
    signingIn: boolean;
    disabled?: boolean;
    verificationCode?: string;
    loopback?: boolean;
    failure?: string;
    signInLabel: string;
    titleId?: string;
    onSignIn: () => void;
    onCancelSignIn: () => void;
}

/** Centered Clowdy Cloud hero block shared between Settings > Cloud and the remote-control sign-in dialog. */
export function CloudSignInHero({
    title,
    description,
    signingIn,
    disabled = false,
    verificationCode,
    loopback,
    failure,
    signInLabel,
    titleId,
    onSignIn,
    onCancelSignIn,
}: CloudSignInHeroProps) {
    return (
        <div className={styles.cloudHero}>
            <div className={styles.cloudBadge} aria-hidden="true">
                <Cloud size={22} />
            </div>
            <div className={styles.cloudCopy}>
                <Text as="h2" id={titleId} variant="heading-4" align="center">
                    {title}
                </Text>
                <Text variant="sm" color="secondary" align="center">
                    {description}
                </Text>
            </div>
            <div className={styles.cloudActions}>
                {signingIn && (
                    <Button variant="bordered" color="secondary" size="md" rounded onPress={onCancelSignIn}>
                        Cancel sign-in
                    </Button>
                )}
                <Button
                    variant="filled"
                    color="contrast"
                    size="md"
                    rounded
                    className={styles.cloudSignIn}
                    isPending={signingIn}
                    isDisabled={disabled}
                    onPress={onSignIn}
                >
                    {signInLabel}
                </Button>
            </div>
            {signingIn && <SignInWaiting code={verificationCode} loopback={loopback} />}
            {failure && (
                <Text variant="sm" color="danger" align="center" role="alert">
                    {failure}
                </Text>
            )}
        </div>
    );
}
