import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { Text } from '@clowdy/components/Text';
import { Textarea } from '@clowdy/components/Textarea';
import { useEffect, useRef, useState } from 'react';

import { executeRoutedTeamGit } from './routedTeamGit';

import type { ChatWorkspaceScope } from '../sidePanel/workspaceTarget';
import type { TeamGitHubOperation } from './gitHubIdentityRules';

const scopeKeys = new WeakMap<ChatWorkspaceScope, number>();
let nextScopeKey = 0;

/** Scope changes unmount pending UI and unsent PR fields */
type ControlsProps = { workspace: ChatWorkspaceScope; refresh: () => void; head?: string; base?: string };

export function RoutedTeamGitControls(props: ControlsProps) {
    let key = scopeKeys.get(props.workspace);
    if (key === undefined) {
        key = ++nextScopeKey;
        scopeKeys.set(props.workspace, key);
    }
    return <Controls key={`${key}:${props.head ?? ''}:${props.base ?? ''}`} {...props} />;
}

/** Explicit team actions; no personal selector, automatic sync or retry */
function Controls({ workspace, refresh, head, base }: ControlsProps) {
    const latest = useRef(workspace);
    latest.current = workspace;
    const [busy, setBusy] = useState(false);
    const pending = useRef(false);
    const active = useRef(true);
    const [error, setError] = useState('');
    const [creating, setCreating] = useState(false);
    const [title, setTitle] = useState('');
    const [body, setBody] = useState('');
    useEffect(() => {
        active.current = true;
        pending.current = false;
        setBusy(false);
        setError('');
        setCreating(false);
        return () => {
            active.current = false;
        };
    }, [workspace]);
    const run = async (operation: TeamGitHubOperation) => {
        if (pending.current || !workspace.isAvailable()) return;
        if (operation === 'create_pull_request' && (!head || !base || head === base)) return;
        pending.current = true;
        setBusy(true);
        setError('');
        try {
            await executeRoutedTeamGit(
                workspace,
                operation,
                operation === 'create_pull_request' && head && base ? { title, head, base, body } : undefined
            );
            if (active.current && latest.current === workspace && workspace.isAvailable()) {
                refresh();
                setCreating(false);
            }
        } catch (failure) {
            if (active.current && latest.current === workspace && workspace.isAvailable()) setError(String(failure));
        } finally {
            if (latest.current === workspace) pending.current = false;
            if (active.current && latest.current === workspace && workspace.isAvailable()) setBusy(false);
        }
    };
    return (
        <div>
            <Text variant="xs">Team GitHub actions</Text>
            <Button size="sm" variant="bordered" isDisabled={busy} onPress={() => void run('fetch')}>
                Fetch with team
            </Button>
            <Button size="sm" variant="bordered" isDisabled={busy || !head} onPress={() => void run('push')}>
                Push with team
            </Button>
            <Button
                size="sm"
                variant="bordered"
                isDisabled={busy || !head || !base || head === base}
                onPress={() => setCreating(value => !value)}
            >
                Create team pull request
            </Button>
            {creating && (
                <form
                    onSubmit={event => {
                        event.preventDefault();
                        void run('create_pull_request');
                    }}
                >
                    <Input type="text" aria-label="Pull request title" value={title} onChange={setTitle} />
                    <Text variant="xs">
                        {head} into {base}
                    </Text>
                    <Textarea aria-label="Pull request description" value={body} onChange={setBody} />
                    <Button
                        type="submit"
                        size="sm"
                        isDisabled={busy || !title.trim() || !head || !base || head === base}
                    >
                        Create pull request with team
                    </Button>
                </form>
            )}
            {error && (
                <Text color="danger" role="alert">
                    {error}
                </Text>
            )}
        </div>
    );
}
