import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import * as m from '@clowdy/i18n/messages';
import { User } from '@clowdy/icons/14';
import { useCallback, useEffect, useRef, useState } from 'react';

import { isUnknownRequest, TransportError } from '../../../daemon/transport';
import { displayError } from '../../../shared/i18nDaemon';
import { useTargetTransport } from '../../../stores/daemonScope';
import { openCommitAuthorForm } from './CommitAuthorForm';

import type { GitIdentitySetup } from '@clowdy/protocol';

/** Who the device commits as, and where that comes from, in the words of the row. */
function authorLine({ identity, source }: GitIdentitySetup): string {
    if (!identity) return m.desktop_commit_author_none();
    const author = `${identity.name} <${identity.email}>`;
    if (source === 'github') return m.desktop_commit_author_from_github({ author });
    if (source === 'clowdy') return m.desktop_commit_author_from_clowdy({ author });

    return author;
}

/** Settings > Source control: the name and email of the commits made on the chosen device. It is read again when the window gets the focus, as git may have been set up in a terminal. */
export function CommitAuthorRow() {
    const transport = useTargetTransport();
    const [setup, setSetup] = useState<GitIdentitySetup>();
    const [failure, setFailure] = useState<unknown>();
    // The newest answer wins: a slow read never puts back what a save has changed.
    const latest = useRef(0);

    const refresh = useCallback(() => {
        const request = ++latest.current;
        transport.getGitIdentity().then(
            answer => {
                if (request !== latest.current) return;
                setSetup(answer);
                setFailure(undefined);
            },
            error => {
                if (request === latest.current) setFailure(error);
            }
        );
    }, [transport]);

    useEffect(() => {
        setSetup(undefined);
        setFailure(undefined);
        refresh();
        window.addEventListener('focus', refresh);

        return () => {
            latest.current++;
            window.removeEventListener('focus', refresh);
        };
    }, [refresh]);

    // A daemon asked with no relay in between has no such page.
    const isOutdated = isUnknownRequest(failure) || (failure instanceof TransportError && failure.status === 404);
    const line = setup
        ? authorLine(setup)
        : failure === undefined
          ? m.desktop_commit_author_reading()
          : isOutdated
            ? m.desktop_daemon_update_device_required()
            : displayError(failure);

    return (
        <SettingsLayout.Row
            searchId="source-control.commit-author"
            icon={<User size={16} />}
            title={m.desktop_commit_author()}
            description={line}
        >
            {!setup && failure !== undefined && !isOutdated ? (
                <Button size="sm" onPress={refresh}>
                    {m.desktop_try_again()}
                </Button>
            ) : (
                <Button
                    size="sm"
                    isDisabled={!setup}
                    onPress={() =>
                        openCommitAuthorForm({
                            transport,
                            identity: setup?.identity,
                            onSaved: saved => {
                                latest.current++;
                                setSetup(saved);
                                setFailure(undefined);
                            },
                        })
                    }
                >
                    {setup && !setup.identity ? m.desktop_commit_author_add() : m.desktop_settings_copy_edit()}
                </Button>
            )}
        </SettingsLayout.Row>
    );
}
