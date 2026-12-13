import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { ListBoxItem, Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { Dialog, Modal, useModalContext } from '@clowdy/components/Modal';
import { Popover } from '@clowdy/components/Popover';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout, useSettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { getLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { Close, Devices, Settings, UserSettings } from '@clowdy/icons/16';
import { useEffect, useRef, useState } from 'react';

import { Policy } from '../administration/Policy';
import { UserAvatar } from '../administration/UserAvatar';
import { getLocaleChoice, isLocaleChoice, setLocaleChoice } from '../locale';
import { AccountSecurity, SignOut } from './AccountSecurity';
import { AppearancePicker } from './AppearancePicker';
import { readAppearance, setAppearance } from './appearance';
import styles from './ProfileSettings.module.css';
import { loadProfile, type Profile, type ProfilePatch, prepareAvatar, saveProfile } from './profile';
import { Field } from './SettingsField';

import type { BackendSocialProviderId } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { Session } from '../auth';
import type { LocaleChoice } from '../locale';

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
            ariaLabel={m.web_profile_settings()}
            overlay
            clickOut
            closeOnEscape
            width={920}
            height="min(650px, 92dvh)"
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
                { id: 'profile', label: m.web_profile(), icon: <Settings /> },
                { id: 'security', label: m.web_account_and_security(), icon: <Devices /> },
                { id: 'preferences', label: m.web_personal_preferences(), icon: <UserSettings /> },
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
            <SettingsLayout.Sidebar
                className={styles.sidebar}
                title={m.web_settings()}
                footer={<SignOut {...props} />}
            />
            <SettingsLayout.Content
                headerRight={
                    <Button
                        ref={closeRef}
                        variant="transparent"
                        className={styles.close}
                        iconOnly
                        aria-label={m.web_close_settings()}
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
    const [retryLanguageSave, setRetryLanguageSave] = useState(false);
    const [appearance, updateAppearance] = useState(readAppearance);
    const upload = useRef<HTMLInputElement>(null);
    const busy = useRef(false);
    useEffect(() => {
        let active = true;
        void loadProfile()
            .then(value => {
                if (value.id !== session.userId) throw new Error(m.web_account_changed_reopen_settings());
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
            setError(cause instanceof Error ? cause.message : m.web_couldn_t_save_your_profile());
        } finally {
            busy.current = false;
            setPending(false);
        }
    }
    function saveLanguage(value: LocaleChoice) {
        void run(async () => {
            setLocaleChoice(value);
            setRetryLanguageSave(true);
            const saved = await saveProfile({ preferredLocale: getLocale() }, session.csrf);
            if (saved.id !== session.userId) throw new Error(m.web_account_changed_reopen_settings());
            setProfile(saved);
            setRetryLanguageSave(false);
        });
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
                    if (saved.id !== session.userId) throw new Error(m.web_account_changed_reopen_settings());
                    setProfile(saved);
                    setName(saved.name);
                    setAvatar(undefined);
                    setNotice(m.web_profile_saved());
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
            {!profile && !error && <Text role="status">{m.web_loading_profile()}</Text>}
            <Field label={m.web_avatar()} description={m.web_upload_an_image_to_represent_your_profile()}>
                <div className={styles.avatarControl}>
                    <MenuTrigger>
                        <Button
                            size="md"
                            variant="transparent"
                            iconOnly
                            aria-label={m.web_change_avatar()}
                            isDisabled={!profile || pending}
                        >
                            {src && failedSrc !== src ? (
                                <img
                                    className={styles.avatar}
                                    src={src}
                                    alt={m.web_your_avatar()}
                                    referrerPolicy="no-referrer"
                                    onError={() => setFailedSrc(src)}
                                />
                            ) : (
                                <UserAvatar userId={session.userId} size="sm" />
                            )}
                        </Button>
                        <Popover placement="bottom end">
                            <Menu aria-label={m.web_avatar_options()}>
                                <MenuItem
                                    id="upload"
                                    text={m.web_upload_image()}
                                    onAction={() => upload.current?.click()}
                                />
                                {profile?.email && (
                                    <MenuItem
                                        id="gravatar"
                                        text={m.web_use_gravatar()}
                                        description={m.web_shares_a_hash_of_your_verified_email_when_saved()}
                                        onAction={() => setAvatar({ kind: 'gravatar' })}
                                    />
                                )}
                                {shown?.kind !== 'gaze' && (
                                    <MenuItem
                                        id="remove"
                                        text={m.web_remove()}
                                        onAction={() => setAvatar({ kind: 'gaze' })}
                                    />
                                )}
                            </Menu>
                        </Popover>
                    </MenuTrigger>
                </div>
                <input
                    ref={upload}
                    hidden
                    type="file"
                    accept="image/png,image/jpeg"
                    aria-label={m.web_avatar_image()}
                    onChange={event => {
                        const file = event.target.files?.[0];
                        event.target.value = '';
                        if (file)
                            void run(async () => setAvatar({ kind: 'upload', dataUrl: await prepareAvatar(file) }));
                    }}
                />
                {avatar?.kind === 'gravatar' && (
                    <Text variant="xs" color="secondary">
                        {m.web_gravatar_selected()}
                    </Text>
                )}
            </Field>
            <Field label={m.web_name()} description={m.web_your_name_as_it_will_appear_to_others()}>
                <Input
                    type="text"
                    aria-label={m.web_name()}
                    value={name}
                    onChange={setName}
                    isRequired
                    maxLength={200}
                    isDisabled={!profile || pending}
                />
            </Field>
            <Field
                label={m.web_language()}
                description={m.web_choose_the_language_for_this_browser_and_future_account_emails()}
            >
                <Select
                    aria-label={m.web_language()}
                    selectedKey={getLocaleChoice()}
                    isDisabled={!profile || pending}
                    items={[
                        { id: 'system', name: m.web_system() },
                        { id: 'en', name: 'English' },
                        { id: 'es', name: 'Español' },
                        { id: 'ru', name: 'Русский' },
                    ]}
                    onSelectionChange={(value: unknown) => {
                        if (isLocaleChoice(value)) saveLanguage(value);
                    }}
                >
                    {item => (
                        <ListBoxItem id={item.id} textValue={item.name}>
                            {item.name}
                        </ListBoxItem>
                    )}
                </Select>
                {retryLanguageSave && !pending && (
                    <Button type="button" variant="inline" onPress={() => saveLanguage(getLocaleChoice())}>
                        {m.web_retry_saving_email_language()}
                    </Button>
                )}
            </Field>
            <Field label={m.web_appearance()} description={m.web_choose_your_preferred_color_theme()}>
                <AppearancePicker
                    theme={appearance}
                    setTheme={value => {
                        try {
                            setAppearance(value);
                            updateAppearance(value);
                        } catch {
                            setError(m.web_couldn_t_save_appearance_on_this_browser());
                        }
                    }}
                />
            </Field>
            {profile && (name !== profile.name || avatar) && (
                <div className={styles.save}>
                    <Button
                        type="submit"
                        isPending={pending}
                        isDisabled={!profile || !name.trim() || (name === profile.name && !avatar)}
                    >
                        {m.web_save_changes()}
                    </Button>
                </div>
            )}
        </form>
    );
}
