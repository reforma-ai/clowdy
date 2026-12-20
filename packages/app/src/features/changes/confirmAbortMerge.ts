import { openConfirmModal } from '@clowdy/components/modals';
import * as m from '@clowdy/i18n/messages';

export function confirmAbortMerge(onConfirm: () => Promise<void>, operation: 'merge' | 'rebase' = 'merge'): void {
    openConfirmModal({
        title: operation === 'rebase' ? m.desktop_git_abort_rebase_title() : m.desktop_git_abort_merge_title(),
        message: operation === 'rebase' ? m.desktop_git_abort_rebase_body() : m.desktop_git_abort_merge_body(),
        confirmLabel: operation === 'rebase' ? m.desktop_git_abort_rebase_action() : m.desktop_git_abort_merge_action(),
        cancelVariant: 'filled',
        destructive: true,
        initialFocus: 'cancel',
        onConfirm,
    });
}
