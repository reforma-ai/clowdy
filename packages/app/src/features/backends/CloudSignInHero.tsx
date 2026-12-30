import { Button, type ButtonProps } from '@clowdy/components/Button';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Cloud } from '@clowdy/icons/14';

import { reasonOf } from '../remote/remoteActions';
import styles from './Backends.module.css';
import { SignInWaiting } from './SignInWaiting';

/** Sign-in button whose progress state becomes an inline Cancel button with a stop spinner, matching Generate PR. */
export function SignInButton({
    signingIn,
    verificationCode,
    loopback = false,
    disabled = false,
    pending = false,
    label,
    variant = 'filled',
    color = 'contrast',
    size = 'md',
    rounded = false,
    fullWidth = false,
    className,
    type = 'button',
    onSignIn,
    onCancelSignIn,
}: {
    signingIn: boolean;
    verificationCode?: string;
    loopback?: boolean;
    disabled?: boolean;
    pending?: boolean;
    label: string;
    variant?: ButtonProps['variant'];
    color?: ButtonProps['color'];
    size?: ButtonProps['size'];
    rounded?: boolean;
    fullWidth?: boolean;
    className?: string;
    type?: 'button' | 'submit';
    onSignIn?: () => void;
    onCancelSignIn: () => void;
}) {
    if (signingIn) {
        const progressLabel = loopback
            ? m.desktop_connections_continue_in_your_browser()
            : verificationCode
              ? m.desktop_connections_cancel_sign_in()
              : m.desktop_connections_opening_your_browser();
        return (
            <Button
                variant="bordered"
                color="secondary"
                size={size}
                rounded={rounded}
                fullWidth={fullWidth}
                className={className}
                aria-label={m.desktop_connections_cancel_sign_in()}
                tooltip={m.desktop_connections_cancel_sign_in()}
                onPress={onCancelSignIn}
            >
                <Spinner size="xxs" className={styles.signInProgress} aria-hidden="true" />
                {progressLabel}
            </Button>
        );
    }

    return (
        <Button
            type={type}
            variant={variant}
            color={color}
            size={size}
            rounded={rounded}
            fullWidth={fullWidth}
            className={className}
            isPending={pending}
            isDisabled={disabled}
            onPress={type === 'submit' ? undefined : onSignIn}
        >
            {label}
        </Button>
    );
}

export interface CloudSignInHeroProps {
    title: string;
    description: string;
    signingIn: boolean;
    disabled?: boolean;
    verificationCode?: string;
    authorizeUrl?: string;
    serverName?: string;
    loopback?: boolean;
    failure?: string | Error;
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
    authorizeUrl,
    serverName,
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
                <SignInButton
                    signingIn={signingIn}
                    verificationCode={verificationCode}
                    loopback={loopback}
                    disabled={disabled}
                    label={signInLabel}
                    variant="filled"
                    color="contrast"
                    size="md"
                    rounded
                    className={styles.cloudSignIn}
                    onSignIn={onSignIn}
                    onCancelSignIn={onCancelSignIn}
                />
            </div>
            {signingIn && verificationCode && !loopback && (
                <SignInWaiting code={verificationCode} authorizeUrl={authorizeUrl} serverName={serverName} />
            )}
            {failure && (
                <Text variant="sm" color="danger" align="center" role="alert">
                    {failure ? reasonOf(failure) : ''}
                </Text>
            )}
        </div>
    );
}
