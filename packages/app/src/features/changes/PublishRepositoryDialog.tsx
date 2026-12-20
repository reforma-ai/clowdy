import { Alert, AlertAction, AlertDescription, AlertIcon, AlertTitle } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { Checkbox } from '@clowdy/components/Checkbox';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { ListBoxItem } from '@clowdy/components/List';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import * as localizedMessages from '@clowdy/i18n/messages';
import { AttentionCircle } from '@clowdy/icons/14';
import { errorMessage } from '@clowdy/lib';
import { type ReactNode, useEffect, useState } from 'react';

import { type Transport, TransportError } from '../../daemon/transport';
import { openEffects } from '../openWith';
import { GitHubAccessActions } from './GitHubAccessActions';
import styles from './PublishRepositoryDialog.module.css';
import {
    destinationAccountWords,
    destinationKey,
    destinationLabel,
    GITHUB_DESTINATION,
    gitLabDestinations,
    isAfterCreation,
    leavesOrigin,
    MAX_REPOSITORY_DESCRIPTION,
    MAX_REPOSITORY_NAME,
    type PublishDestination,
    publishRepository,
    publishRequestOf,
    repositoryNameOf,
    repositoryNameProblem,
    PUBLISH_DIALOG_TEXT as TEXT,
} from './publishRepository';

import type { PlaceFacts } from './gitFacts';

export interface PublishRepositoryOptions {
    transport: Transport;
    /** The place whose repository is published: its facts are read again when the daemon has answered, whichever way. */
    facts: PlaceFacts;
    /** The folder's path, whose last part is the name the repository is offered under. */
    folderPath: string;
    /** Opens Settings > Source control, where `gh` is installed and signed in: the dialog has no `RootStore`. It closes first, so Settings is not under it. */
    openSettings: () => void;
}

/** What the dialog knows of the person's GitHub login: it is being read, there is one, `gh` cannot tell (missing, no login) or it could not be asked. */
type AccountState =
    | { kind: 'loading' }
    | {
          kind: 'ready';
          login: string;
          /** The organizations of GitHub, or the groups of GitLab. */
          groups: string[];
      }
    | { kind: 'no_gh' | 'not_signed_in' }
    | { kind: 'failed'; message: string };

/** Why a publish failed, with the daemon's hint when it has one. */
interface Failure {
    message: string;
    hint?: string;
    /** The repository was made on GitHub: publishing again is not the way, it would be refused as taken. */
    afterCreation: boolean;
    details?: unknown;
}

const failureOf = (error: unknown): Failure => {
    const message = errorMessage(error);

    return {
        message,
        ...(error instanceof TransportError && error.hint !== undefined && { hint: error.hint }),
        afterCreation: isAfterCreation(message),
        details: error instanceof TransportError ? error.details : undefined,
    };
};

/** The key of the organization or group select's first choice, which no login can be (a login has no colon). */
const NONE = 'none:';
const orgKey = (login: string) => `org:${login}`;

/** Opens "Publish Repository": the form that creates the repository on GitHub for the account `gh` is signed in to and publishes the place's branch. It takes the daemon and the facts and no `RootStore`: a window made by `Modal.create` has no React context. */
export function openPublishRepositoryDialog(options: PublishRepositoryOptions): void {
    openFormDialog({
        id: 'publish-repository',
        width: 440,
        // A stray click outside keeps what was typed: Escape and the close button close it.
        clickOut: false,
        component: <PublishRepositoryDialog {...options} />,
    });
}

/** Reads the account of a destination when the dialog opens, when another destination is chosen and when the person asks. */
function useAccount(
    transport: Transport,
    destination: PublishDestination
): { account: AccountState; retry: () => void } {
    const [account, setAccount] = useState<AccountState>({ kind: 'loading' });
    const [attempt, setAttempt] = useState(0);
    const host = destination.kind === 'gitlab' ? destination.host : undefined;

    useEffect(() => {
        let active = true;
        const read =
            host === undefined
                ? transport
                      .getGitHubAccount()
                      .then(result =>
                          result.state === 'ready'
                              ? ({ kind: 'ready', login: result.login, groups: result.organizations } as const)
                              : ({ kind: result.state } as const)
                      )
                : transport
                      .getGitLabAccount(host)
                      .then(result =>
                          result.state === 'ready'
                              ? ({ kind: 'ready', login: result.login, groups: result.groups } as const)
                              : ({ kind: result.state } as const)
                      );

        setAccount(current => (current.kind === 'loading' ? current : { kind: 'loading' }));
        read.then(
            next => {
                if (active) setAccount(next);
            },
            error => {
                if (active) setAccount({ kind: 'failed', message: errorMessage(error) });
            }
        );

        return () => {
            active = false;
        };
    }, [transport, host, attempt]);

    return { account, retry: () => setAttempt(count => count + 1) };
}

/** The GitLab hosts to offer, read once when the dialog opens. A failed or slow read leaves GitHub alone: nothing is offered until it answers. */
function useGitLabDestinations(transport: Transport): PublishDestination[] {
    const [destinations, setDestinations] = useState<PublishDestination[]>([]);

    useEffect(() => {
        let active = true;

        transport.getGitLabSetup().then(
            setup => {
                if (active) setDestinations(gitLabDestinations(setup));
            },
            () => {}
        );

        return () => {
            active = false;
        };
    }, [transport]);

    return destinations;
}

/** A callout in the dialog's body, with the icon of a problem: what is wrong and what to do about it. */
function Notice({ color = 'warning', children }: { color?: 'warning' | 'danger'; children: ReactNode }) {
    return (
        <Alert color={color}>
            <AlertIcon>
                <AttentionCircle />
            </AlertIcon>
            {children}
        </Alert>
    );
}

/** `gh` cannot tell who is signed in, with what to do about it: the way to Settings, where GitHub is set up. */
function Setup({ title, hint, onSetup }: { title: string; hint: string; onSetup: () => void }) {
    return (
        <Notice>
            <AlertTitle>{title}</AlertTitle>
            <AlertDescription className="select-text">{hint}</AlertDescription>
            <AlertAction>
                <Button variant="bordered" size="sm" onPress={onSetup}>
                    {TEXT.openSettings}
                </Button>
            </AlertAction>
        </Notice>
    );
}

export function PublishRepositoryDialog({ transport, facts, folderPath, openSettings }: PublishRepositoryOptions) {
    const { modal } = useModalContext();
    const gitLab = useGitLabDestinations(transport);
    const [destination, setDestination] = useState<PublishDestination>(GITHUB_DESTINATION);
    const { account, retry } = useAccount(transport, destination);
    const isGitLab = destination.kind === 'gitlab';
    const where = destinationLabel(destination);
    const [name, setName] = useState(() => repositoryNameOf(folderPath));
    const [description, setDescription] = useState('');
    const [isPrivate, setPrivate] = useState(true);
    const [group, setGroup] = useState<string>();
    const [pending, setPending] = useState(false);
    const [failure, setFailure] = useState<Failure>();
    const problem = repositoryNameProblem(name);
    const ready = account.kind === 'ready';

    // The request cannot be cancelled safely (the repository may be half made), so the dialog stays until the daemon has answered.
    useEffect(() => {
        modal.setDismissable(!pending);
    }, [modal, pending]);

    const submit = async () => {
        if (!ready || pending || problem !== undefined || failure?.afterCreation) return;

        setFailure(undefined);
        setPending(true);

        try {
            await publishRepository(
                facts,
                transport,
                publishRequestOf(destination, {
                    name: name.trim(),
                    ...(description.trim() !== '' && { description: description.trim() }),
                    private: isPrivate,
                    ...(group !== undefined && { group }),
                })
            );
            modal.cancel();
        } catch (error) {
            setFailure(failureOf(error));
            setPending(false);
        }
    };

    const setup = () => {
        modal.cancel();
        openSettings();
    };
    const hint = failure?.hint ?? (failure && leavesOrigin(failure.message) ? TEXT.createdHint : undefined);
    const groups = ready ? account.groups : [];
    const groupLabel = isGitLab ? TEXT.group : TEXT.organization;
    const choices = [
        { id: NONE, label: isGitLab ? TEXT.noGroup : TEXT.noOrganization },
        ...groups.map(login => ({ id: orgKey(login), label: login })),
    ];
    const destinations = [GITHUB_DESTINATION, ...gitLab].map(choice => ({
        id: destinationKey(choice),
        label: destinationLabel(choice),
        choice,
    }));

    return (
        <DialogLayout
            title={TEXT.title}
            onSubmit={() => void submit()}
            actions={
                <>
                    <Button variant="bordered" isDisabled={pending} onPress={() => modal.cancel()}>
                        {TEXT.cancel}
                    </Button>
                    <Button
                        type="submit"
                        color="primary"
                        isDisabled={!ready || problem !== undefined || failure?.afterCreation}
                        isPending={pending}
                    >
                        {TEXT.publish}
                    </Button>
                </>
            }
        >
            {gitLab.length > 0 && (
                <FormField layout="vertical" size="sm" isDisabled={pending}>
                    <FormField.Label>{TEXT.destination}</FormField.Label>
                    <Select
                        aria-label={TEXT.destination}
                        size="sm"
                        variant="bordered"
                        items={destinations}
                        selectedKey={destinationKey(destination)}
                        onSelectionChange={(key: unknown) => {
                            const picked = destinations.find(item => item.id === key);

                            if (!picked || picked.id === destinationKey(destination)) return;

                            setDestination(picked.choice);
                            setGroup(undefined);
                            setFailure(undefined);
                        }}
                    >
                        {item => <ListBoxItem id={item.id} text={item.label} />}
                    </Select>
                </FormField>
            )}
            {account.kind === 'loading' && (
                <Text variant="sm" color="secondary" role="status" className={styles.status}>
                    {isGitLab ? TEXT.loadingGitLab : TEXT.loading}
                </Text>
            )}
            {account.kind === 'no_gh' && (
                <Setup title={isGitLab ? TEXT.noGlab : TEXT.noGh} hint={TEXT.noGhHint} onSetup={setup} />
            )}
            {account.kind === 'not_signed_in' && (
                <Setup
                    title={isGitLab ? TEXT.notSignedInGitLab(where) : TEXT.notSignedIn}
                    hint={TEXT.notSignedInHint}
                    onSetup={setup}
                />
            )}
            {account.kind === 'failed' && (
                <Notice color="danger">
                    <AlertTitle>{isGitLab ? TEXT.accountFailedGitLab : TEXT.accountFailed}</AlertTitle>
                    <AlertDescription className="select-text">{account.message}</AlertDescription>
                    <AlertAction>
                        <Button variant="bordered" size="sm" onPress={retry}>
                            {TEXT.retry}
                        </Button>
                    </AlertAction>
                </Notice>
            )}
            {account.kind === 'ready' && (
                <div className={styles.fields}>
                    <FormField layout="vertical" size="sm">
                        <FormField.Label>{TEXT.account}</FormField.Label>
                        <Input
                            type="text"
                            size="sm"
                            variant="bordered"
                            value={destinationAccountWords(destination, account.login)}
                            isReadOnly
                        />
                    </FormField>

                    <FormField layout="vertical" size="sm" isInvalid={problem !== undefined} isDisabled={pending}>
                        <FormField.Label>{TEXT.name}</FormField.Label>
                        <Input
                            type="text"
                            size="sm"
                            variant="bordered"
                            value={name}
                            onChange={value => {
                                setName(value);
                                // A new name answers a refusal of the old one; it does not undo a repository that was made.
                                setFailure(current => (current?.afterCreation ? current : undefined));
                            }}
                            maxLength={MAX_REPOSITORY_NAME}
                            autoFocus
                            autoSelect
                            spellCheck={false}
                            autoCapitalize="off"
                        />
                        {problem && <FormField.Error>{problem}</FormField.Error>}
                    </FormField>

                    <FormField layout="vertical" size="sm" isDisabled={pending}>
                        <FormField.Label>{TEXT.description}</FormField.Label>
                        <Input
                            type="text"
                            size="sm"
                            variant="bordered"
                            value={description}
                            onChange={setDescription}
                            maxLength={MAX_REPOSITORY_DESCRIPTION}
                        />
                    </FormField>

                    <Checkbox size="sm" isSelected={isPrivate} onChange={setPrivate} isDisabled={pending}>
                        <Text variant="sm">{TEXT.private}</Text>
                    </Checkbox>

                    {groups.length > 0 && (
                        <FormField layout="vertical" size="sm" isDisabled={pending}>
                            <FormField.Label>{groupLabel}</FormField.Label>
                            <Select
                                aria-label={groupLabel}
                                size="sm"
                                variant="bordered"
                                items={choices}
                                selectedKey={group === undefined ? NONE : orgKey(group)}
                                onSelectionChange={(key: unknown) => {
                                    const picked = choices.find(choice => choice.id === key);

                                    if (picked) setGroup(picked.id === NONE ? undefined : picked.label);
                                }}
                            >
                                {choice => <ListBoxItem id={choice.id} text={choice.label} />}
                            </Select>
                        </FormField>
                    )}
                </div>
            )}
            {failure && (
                <Notice color="danger">
                    <AlertDescription className="select-text">{failure.message}</AlertDescription>
                    <PublishAccessSteps details={failure.details} />
                    <GitHubAccessActions details={failure.details} transport={transport} />
                    {hint && (
                        <Text variant="xs" color="secondary" select="text">
                            {hint}
                        </Text>
                    )}
                </Notice>
            )}
        </DialogLayout>
    );
}

/** Creating and granting are explicit browser steps; only the form submission retries the publish */
export function PublishAccessSteps({ details }: { details: unknown }) {
    if (!details || typeof details !== 'object' || !('reason' in details) || details.reason !== 'create_required')
        return null;
    if (!('owner' in details) || !('name' in details) || !('createUrl' in details) || !('installUrl' in details))
        return null;
    if (typeof details.createUrl !== 'string' || typeof details.installUrl !== 'string') return null;
    const { createUrl, installUrl } = details;
    return (
        <>
            <Text variant="sm">
                {localizedMessages.desktop_settings_repo_publish_create_first({
                    repo: `${String(details.owner)}/${String(details.name)}`,
                })}
            </Text>
            <Button size="sm" variant="bordered" onPress={() => openEffects.openUrl(createUrl)}>
                {localizedMessages.desktop_git_create_repository()}
            </Button>
            <Button size="sm" variant="bordered" onPress={() => openEffects.openUrl(installUrl)}>
                {localizedMessages.desktop_git_grant_repo_access()}
            </Button>
        </>
    );
}
