import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { Dialog, Modal, useModalContext } from '@clowdy/components/Modal';
import { SettingsLayout, useSettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { Close, Devices, Settings, UserSettings } from '@clowdy/icons/16';
import { useEffect, useRef, useState } from 'react';

import { Policy } from '../administration/Policy';
import { UserAvatar } from '../administration/UserAvatar';
import { AccountSecurity, SignOut } from './AccountSecurity';
import { type Appearance, readAppearance, setAppearance } from './appearance';
import styles from './ProfileSettings.module.css';
import { loadProfile, type Profile, type ProfilePatch, prepareAvatar, saveProfile } from './profile';
import { Field } from './SettingsField';

import type { BackendSocialProviderId } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { Session } from '../auth';

export interface ProfileSettingsProps {
    session: Session;
    providers: BackendSocialProviderId[];
    emailVerification: boolean;
    passwordRecovery: boolean;
    onSignedOut: () => void;
    onProfileChange?: (profile: Profile) => void;
    onRefreshAccess: () => void;
    initialSection?: 'profile' | 'security' | 'preferences';
    feedback?: ReactNode;
}
export function ProfileSettingsModal(
    props: ProfileSettingsProps & { isOpen: boolean; onOpenChange: (open: boolean) => void }
) {
    return (
        <Dialog
            isOpen={props.isOpen}
            onOpenChange={props.onOpenChange}
            ariaLabel="Profile settings"
            overlay
            clickOut
            closeOnEscape
            width={960}
            height="min(720px, 92dvh)"
            padding={0}
            scrollable={false}
            closeButton={false}
        >
            <ModalContent key={`${props.session.backendId}:${props.session.userId}`} {...props} />
        </Dialog>
    );
}
function ModalContent(props: ProfileSettingsProps) {
    const { modal } = useModalContext();
    useEffect(() => {
        const keyDown = (event: KeyboardEvent) => {
            if (document.activeElement !== document.body || Modal.visible.at(-1) !== modal) return;
            if (event.key === 'Escape') {
                event.preventDefault();
                void modal.close();
            } else if (event.key === 'Tab') {
                event.preventDefault();
                modal.focus();
            }
        };
        document.addEventListener('keydown', keyDown);
        return () => document.removeEventListener('keydown', keyDown);
    }, [modal]);
    return <ProfileSettings {...props} close={() => void modal.close()} />;
}
export function ProfileSettings(props: ProfileSettingsProps & { close: () => void }) {
    return (
        <SettingsLayout
            className={styles.window}
            defaultSelected={props.initialSection ?? 'profile'}
            items={[
                { id: 'profile', label: 'Profile', icon: <Settings /> },
                { id: 'security', label: 'Account and Security', icon: <Devices /> },
                { id: 'preferences', label: 'Personal preferences', icon: <UserSettings /> },
            ]}
        >
            <Body {...props} />
        </SettingsLayout>
    );
}
function Body(props: ProfileSettingsProps & { close: () => void }) {
    const { selectedId, stack } = useSettingsLayout();
    const closeRef = useRef<HTMLButtonElement>(null);
    useEffect(() => {
        const frame = requestAnimationFrame(() => {
            closeRef.current?.focus();
        });
        return () => cancelAnimationFrame(frame);
    }, [selectedId, stack.length]);
    return (
        <>
            <SettingsLayout.Sidebar className={styles.sidebar} title="Settings" footer={<SignOut {...props} />} />
            <SettingsLayout.Content
                headerRight={
                    <Button
                        ref={closeRef}
                        variant="transparent"
                        iconOnly
                        aria-label="Close settings"
                        onPress={props.close}
                    >
                        <Close />
                    </Button>
                }
            >
                {selectedId === 'profile' && <ProfilePane {...props} />}
                {selectedId === 'security' && (
                    <>
                        {props.feedback}
                        <AccountSecurity {...props} />
                    </>
                )}
                {selectedId === 'preferences' && (
                    <Policy personal admin session={props.session} unavailable={props.onRefreshAccess} />
                )}
            </SettingsLayout.Content>
        </>
    );
}
function ProfilePane({ session, onProfileChange }: ProfileSettingsProps) {
    const [profile, setProfile] = useState<Profile>();
    const [name, setName] = useState('');
    const [avatar, setAvatar] = useState<ProfilePatch['avatar']>();
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [failedSrc, setFailedSrc] = useState<string>();
    const [pending, setPending] = useState(false);
    const [appearance, updateAppearance] = useState(readAppearance);
    const upload = useRef<HTMLInputElement>(null);
    const busy = useRef(false);
    useEffect(() => {
        let active = true;
        void loadProfile()
            .then(value => {
                if (value.id !== session.userId) throw new Error('Account changed. Reopen settings');
                if (active) {
                    setProfile(value);
                    setName(value.name);
                }
            })
            .catch(cause => {
                if (active) setError(cause.message);
            });
        return () => {
            active = false;
        };
    }, [session.userId]);
    async function run(action: () => Promise<void>) {
        if (busy.current) return;
        busy.current = true;
        setPending(true);
        setError('');
        setNotice('');
        try {
            await action();
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Couldn’t save your profile');
        } finally {
            busy.current = false;
            setPending(false);
        }
    }
    const shown = avatar ?? profile?.avatar;
    const src =
        shown?.kind === 'upload'
            ? shown.dataUrl
            : shown?.kind === 'gravatar' && 'url' in shown
              ? String(shown.url)
              : undefined;
    return (
        <form
            className={styles.page}
            onSubmit={event => {
                event.preventDefault();
                void run(async () => {
                    if (!profile || !name.trim()) return;
                    const saved = await saveProfile({ name: name.trim(), ...(avatar ? { avatar } : {}) }, session.csrf);
                    if (saved.id !== session.userId) throw new Error('Account changed. Reopen settings');
                    setProfile(saved);
                    setName(saved.name);
                    setAvatar(undefined);
                    setNotice('Profile saved');
                    onProfileChange?.(saved);
                });
            }}
        >
            {error && (
                <Text role="alert" color="danger">
                    {error}
                </Text>
            )}
            {notice && <Text role="status">{notice}</Text>}
            {!profile && !error && <Text role="status">Loading profile…</Text>}
            <Field label="Avatar" description="Upload an image to represent your profile">
                <div className={styles.actions}>
                    {src && failedSrc !== src ? (
                        <img
                            className={styles.avatar}
                            src={src}
                            alt="Your avatar"
                            referrerPolicy="no-referrer"
                            onError={() => setFailedSrc(src)}
                        />
                    ) : (
                        <UserAvatar userId={session.userId} size="md" />
                    )}
                    <Button size="sm" isDisabled={!profile || pending} onPress={() => upload.current?.click()}>
                        Upload image
                    </Button>
                    <Button
                        size="sm"
                        variant="ghost"
                        isDisabled={!profile || pending}
                        onPress={() => setAvatar({ kind: 'gaze' })}
                    >
                        Remove
                    </Button>
                </div>
                <input
                    ref={upload}
                    hidden
                    type="file"
                    accept="image/png,image/jpeg"
                    aria-label="Avatar image"
                    onChange={event => {
                        const file = event.target.files?.[0];
                        event.target.value = '';
                        if (file)
                            void run(async () => setAvatar({ kind: 'upload', dataUrl: await prepareAvatar(file) }));
                    }}
                />
                <Button
                    size="sm"
                    variant="inline"
                    isDisabled={!profile?.email || pending}
                    onPress={() => setAvatar({ kind: 'gravatar' })}
                >
                    Use Gravatar
                </Button>
                <Text variant="xs" color="secondary">
                    Gravatar receives a hash of your verified email only after you choose it and save
                </Text>
            </Field>
            <Field label="Name" description="Your name as it will appear to others">
                <Input
                    type="text"
                    aria-label="Name"
                    value={name}
                    onChange={setName}
                    isRequired
                    maxLength={200}
                    isDisabled={!profile || pending}
                />
            </Field>
            <Field label="Appearance" description="Choose your preferred color theme">
                <div className={styles.appearance} role="group" aria-label="Appearance">
                    {(['light', 'dark', 'system'] as Appearance[]).map(value => (
                        <Button
                            key={value}
                            variant="transparent"
                            className={styles.themeOption}
                            aria-pressed={appearance === value}
                            onPress={() => {
                                try {
                                    setAppearance(value);
                                    updateAppearance(value);
                                } catch {
                                    setError('Couldn’t save appearance on this browser');
                                }
                            }}
                        >
                            <span className={styles.themePreview} data-mode={value}>
                                <span />
                            </span>
                            {value[0]!.toUpperCase() + value.slice(1)}
                        </Button>
                    ))}
                </div>
            </Field>
            <div className={styles.save}>
                <Button
                    type="submit"
                    isPending={pending}
                    isDisabled={!profile || !name.trim() || (name === profile.name && !avatar)}
                >
                    Save changes
                </Button>
            </div>
        </form>
    );
}
