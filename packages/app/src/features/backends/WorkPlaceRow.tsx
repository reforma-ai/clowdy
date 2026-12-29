import { ListBoxItem } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';

import { useRootStore } from '../../stores';
import { unsavedFileCount } from '../files/useFilesStore';
import { reasonOf } from '../remote/remoteActions';
import { busyTerminals, changeWorkPlace, workPlaceOf } from './workPlace';

import type { BackendsBridge, WorkPlace } from '../../bridge/backends';

const POLL_MS = 5000;

const fail = (error: unknown) => void toast.error({ title: m.desktop_work_place_failed(), message: reasonOf(error) });

/** Whether an agent works on this computer, asked again while the row shows. */
function useIsWorking(isAsked: boolean): boolean {
    const { computer } = useRootStore();
    const [isWorking, setIsWorking] = useState(false);

    useEffect(() => {
        if (!isAsked) return;
        const request = new AbortController();
        const read = () =>
            void computer.getHealth(request.signal).then(
                ({ activeRuns }) => {
                    if (!request.signal.aborted) setIsWorking(Boolean(activeRuns));
                },
                () => undefined
            );
        read();
        const timer = setInterval(read, POLL_MS);
        return () => {
            request.abort();
            clearInterval(timer);
        };
    }, [computer, isAsked]);

    return isAsked && isWorking;
}

/** The devices the app uses. A shell that cannot leave this computer out offers the other two choices. */
export const WorkPlaceRow = observer(function WorkPlaceRow({
    bridge,
    endsRemoteAccess,
}: {
    bridge: BackendsBridge;
    /** Other devices can use this computer now, and will not once it is off. */
    endsRemoteAccess: boolean;
}) {
    const root = useRootStore();
    const place = workPlaceOf(root);
    const canLeave = Boolean(bridge.setWorkPlace);
    const isWorking = useIsWorking(canLeave && place !== 'remote');
    const [isSaving, setIsSaving] = useState(false);
    const options: { id: WorkPlace; label: string; description?: string; isDisabled?: boolean }[] = [
        { id: 'all', label: m.desktop_work_place_all() },
        { id: 'local', label: m.desktop_work_place_local(), description: m.desktop_work_place_local_description() },
        ...(canLeave
            ? [
                  {
                      id: 'remote' as const,
                      label: m.desktop_work_place_remote(),
                      description: isWorking
                          ? m.desktop_work_place_agent_working()
                          : m.desktop_work_place_remote_description(),
                      isDisabled: isWorking,
                  },
              ]
            : []),
    ];

    const change = async (next: WorkPlace) => {
        setIsSaving(true);
        try {
            await changeWorkPlace(root, bridge, next);
        } catch (error) {
            fail(error);
        } finally {
            setIsSaving(false);
        }
    };

    /** What the person loses with this computer going or coming back, one sentence each. */
    const lossesOf = async (next: WorkPlace): Promise<string[]> => {
        if (next !== 'remote' && !root.cloudOnly) return [];
        const unsaved = unsavedFileCount();
        const terminals = next === 'remote' ? await busyTerminals(root) : 0;
        return [
            ...(unsaved > 0 ? [m.desktop_work_place_loses_edits({ count: unsaved })] : []),
            ...(terminals > 0 ? [m.desktop_work_place_closes_terminals({ count: terminals })] : []),
            ...(next === 'remote' && endsRemoteAccess ? [m.desktop_work_place_ends_remote_access()] : []),
        ];
    };

    const choose = async (next: WorkPlace) => {
        if (next === place || isSaving) return;
        setIsSaving(true);
        let losses: string[];
        try {
            losses = await lossesOf(next);
        } catch (error) {
            return fail(error);
        } finally {
            setIsSaving(false);
        }
        if (losses.length === 0) return change(next);
        const isLeaving = next === 'remote';
        openConfirmModal({
            title: isLeaving ? m.desktop_work_place_confirm_title() : m.desktop_work_place_confirm_back_title(),
            message: [...losses, ...(isLeaving ? [m.desktop_work_place_keeps_chats()] : [])].join(' '),
            confirmLabel: m.desktop_work_place_confirm(),
            onConfirm: () => change(next),
        });
    };

    return (
        <SettingsLayout.Row
            searchId="machines.work-place"
            title={m.desktop_work_place_title()}
            description={m.desktop_work_place_description()}
        >
            <Select
                aria-label={m.desktop_work_place_title()}
                aria-busy={isSaving || undefined}
                size="sm"
                isDisabled={isSaving}
                items={options}
                selectedKey={place}
                valueDisplay="text"
                placement="bottom end"
                onSelectionChange={(key: unknown) => {
                    const choice = options.find(option => option.id === key);
                    if (choice) void choose(choice.id);
                }}
            >
                {option => (
                    <ListBoxItem
                        id={option.id}
                        text={option.label}
                        description={option.description}
                        stacked={option.description !== undefined}
                        isDisabled={option.isDisabled}
                    />
                )}
            </Select>
        </SettingsLayout.Row>
    );
});
