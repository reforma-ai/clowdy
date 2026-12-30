import { toast } from '@clowdy/components/Toast';
import { useCallback, useEffect, useState } from 'react';

import { displayError } from '../../../shared/i18nDaemon';
import { useRootStore } from '../../../stores';
import { daemonCommand, useTargetTransport } from '../../../stores/daemonScope';
import { devicePreferences, WIDGETS_SKILL } from '../../../stores/devicePreferences';

import type { Project, SkillCatalog } from '@clowdy/protocol';
import type { Transport } from '../../../daemon/transport';

export type SkillsState =
    | { status: 'loading' }
    | { status: 'failed'; message: string }
    | { status: 'ready'; catalog: SkillCatalog };

const loading: SkillsState = { status: 'loading' };

interface PendingToggle {
    name: string;
    transport: Transport;
    refreshAttempt?: number;
}

/** Fetch each scope independently so a failing project does not hide the other scopes. */
export function useSkills(projects: readonly Project[]) {
    const root = useRootStore();
    const transport = useTargetTransport();
    const { skillsRevision } = root;
    const [result, setResult] = useState<{
        projectKey: string;
        transport?: Transport;
        scopes: Record<string, SkillsState>;
    }>({ projectKey: '', scopes: {} });
    const [{ attempt, toggles }, setRefresh] = useState<{ attempt: number; toggles: PendingToggle[] }>({
        attempt: 0,
        toggles: [],
    });
    // Folder changes affect the project catalog even when its ID stays the same.
    const projectKey = JSON.stringify(projects.map(project => [project.id, project.folders]));

    useEffect(() => {
        let current = true;
        const ids: string[] = JSON.parse(projectKey).map((project: [string]) => project[0]);
        // Keep the rows mounted while refreshing catalogs for the same device and folders.
        setResult(previous => {
            const scopes =
                previous.projectKey === projectKey && previous.transport === transport
                    ? Object.fromEntries(
                          Object.entries(previous.scopes).filter(([, state]) => state.status === 'ready')
                      )
                    : {};
            return { projectKey, transport, scopes };
        });

        const settle = (id: string, state: SkillsState) => {
            if (!current) return;
            setResult(previous => ({ ...previous, scopes: { ...previous.scopes, [id]: state } }));
            if (id !== '') return;

            // A global read can confirm only the writes that finished before it started.
            setRefresh(previous => {
                const toggles = previous.toggles.filter(
                    toggle => toggle.transport !== transport || (toggle.refreshAttempt ?? Infinity) > attempt
                );
                return toggles.length === previous.toggles.length ? previous : { ...previous, toggles };
            });
        };

        for (const id of ['', ...ids]) {
            transport.getSkills(id || undefined).then(
                catalog => settle(id, { status: 'ready', catalog }),
                error =>
                    settle(id, { status: 'failed', message: error instanceof Error ? error.message : String(error) })
            );
        }
        return () => {
            current = false;
        };
    }, [transport, projectKey, skillsRevision, attempt]);

    const reload = useCallback(() => setRefresh(previous => ({ ...previous, attempt: previous.attempt + 1 })), []);
    const toggle = useCallback(
        async (name: string, enabled: boolean) => {
            const pending = { name, transport };
            setRefresh(previous => ({ ...previous, toggles: [...previous.toggles, pending] }));
            try {
                const result = await daemonCommand(root, transport, { type: 'skills.setEnabled', name, enabled });
                if (!result.ok) toast.error({ message: displayError(result.error) });
                // Settings > Chat has this one for the whole account.
                else if (name === WIDGETS_SKILL)
                    devicePreferences.choose('chatWidgets', enabled, root.sessionForTransport(transport));
            } catch (error) {
                toast.error({ message: displayError(error) });
            } finally {
                setRefresh(previous => {
                    const attempt = previous.attempt + 1;
                    return {
                        attempt,
                        toggles: previous.toggles.map(toggle =>
                            toggle === pending ? { ...toggle, refreshAttempt: attempt } : toggle
                        ),
                    };
                });
            }
        },
        [root, transport]
    );

    const scopes = result.projectKey === projectKey && result.transport === transport ? result.scopes : {};
    const pending = new Set(toggles.filter(toggle => toggle.transport === transport).map(toggle => toggle.name));
    return { scope: (id: string) => scopes[id] ?? loading, pending, reload, toggle };
}
