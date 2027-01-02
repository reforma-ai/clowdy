import { openConfirmModal } from '@clowdy/components/modals';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';

import { type AutomationError, failureOf } from './automationsApi';

import type { AutomationDetail, AutomationListItem, AutomationRunListItem } from '@clowdy/protocol';
import type { AutomationsStore } from './AutomationsStore';

const REASONS: Partial<Record<NonNullable<AutomationError['reason']>, () => string>> = {
    newer_version: m.automation_newer_version,
    not_verified: m.automation_confirm_first,
    place_missing: m.automation_problem_device_missing,
    device_offline: m.automation_retry_needs_device,
    device_not_ready: m.automation_readiness_not_ready,
    run_state: m.automation_run_state_changed,
    name_taken: m.automation_name_taken,
    too_many: m.automation_too_many_short,
    task_needed: m.automation_task_needed,
    task_missing: m.automation_task_deleted,
};

/** A refusal in the person's words. What an older app does not pass on is told in Cloud's. */
export function refusalText(error: unknown): string {
    const reason = (error as Partial<AutomationError>).reason;
    const known = reason && REASONS[reason]?.();
    if (known) return known;
    const { kind, message } = failureOf(error);
    return kind === 'away' ? m.automation_cloud_away() : message;
}

/** Does it, and says in a toast what went wrong. */
async function attempt<T>(title: string, work: () => Promise<T>): Promise<T | undefined> {
    try {
        return await work();
    } catch (error) {
        toast.error({ title, message: refusalText(error) });
        return undefined;
    }
}

export async function switchAutomation(
    store: AutomationsStore,
    { id }: AutomationListItem,
    enabled: boolean
): Promise<void> {
    const saved = await attempt(enabled ? m.automation_turn_on_failed() : m.automation_turn_off_failed(), () =>
        store.api.setEnabled(id, enabled)
    );
    if (!saved) return;
    const { endedRuns, ...automation } = saved;
    store.putAutomation(automation);
    if (endedRuns) toast.success({ title: m.automation_ended_runs({ count: endedRuns }) });
}

export async function runAutomation(
    store: AutomationsStore,
    { id }: AutomationListItem,
    task?: string
): Promise<AutomationRunListItem | undefined> {
    return attempt(m.automation_run_failed(), () =>
        store.once(`run:${id}:${task ?? ''}`, key => store.api.run(id, key, task))
    );
}

export async function confirmAutomation(store: AutomationsStore, { id, version }: AutomationDetail): Promise<void> {
    const saved = await attempt(m.automation_confirm_failed(), () => store.api.verify(id, version));
    if (saved) store.putAutomation(saved);
    else void store.readAutomation(id);
}

/** Brings the last confirmed version back as a new one. */
export async function putBackAutomation(
    store: AutomationsStore,
    { id, version, verifiedVersion }: AutomationDetail
): Promise<AutomationDetail | undefined> {
    if (verifiedVersion === null) return undefined;
    const saved = await attempt(m.automation_put_back_failed(), () =>
        store.once(`back:${id}:${version}`, key => store.api.save(id, { fromVersion: verifiedVersion }, version, key))
    );
    if (saved) store.putAutomation(saved);
    else void store.readAutomation(id);
    return saved;
}

export function removeAutomation(
    store: AutomationsStore,
    { id, name }: AutomationListItem,
    onRemoved: () => void
): void {
    openConfirmModal({
        title: m.automation_delete_title({ name }),
        message: m.automation_delete_message(),
        confirmLabel: m.automation_delete(),
        destructive: true,
        onConfirm: async () => {
            const removed = await attempt(m.automation_delete_failed(), () => store.api.remove(id));
            if (!removed) return;
            store.forget(id);
            onRemoved();
        },
    });
}

export async function actOnRun(
    store: AutomationsStore,
    run: AutomationRunListItem,
    action: 'cancel' | 'retry' | 'again'
): Promise<AutomationRunListItem | undefined> {
    const title = {
        cancel: m.automation_cancel_failed,
        retry: m.automation_retry_failed,
        again: m.automation_run_failed,
    }[action]();
    const next = await attempt(title, () =>
        action === 'cancel'
            ? store.api.cancel(run.id)
            : store.once(`${action}:${run.id}`, key => store.api[action](run.id, key))
    );
    if (next) store.putRun(next);
    else store.refreshRuns();
    return next;
}
