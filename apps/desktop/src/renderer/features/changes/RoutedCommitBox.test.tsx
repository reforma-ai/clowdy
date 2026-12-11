// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID, withFixtureWorkspace } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { PlaceFacts } from './gitFacts';
import { PlaceChanges } from './PlaceChanges';
import { RoutedCommitBox } from './RoutedCommitBox';

import type { ChatWorkspaceScope } from '../sidePanel/workspaceTarget';
import type { DiscardDialogOptions } from './DiscardDialog';

const confirmation = vi.hoisted(() => ({ options: undefined as DiscardDialogOptions | undefined }));
vi.mock('./DiscardDialog', () => ({
    openDiscardDialog: (options: DiscardDialogOptions) => {
        confirmation.options = options;
    },
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const press = async (target: Element) =>
    act(async () => {
        target.dispatchEvent(
            new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
        target.dispatchEvent(
            new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
        target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });

it.each([false, true])(
    'uses the routed checklist and refuses retired discard confirmation: retirement=%s',
    async retired => {
        const transport = new FixtureTransport({ data: withFixtureWorkspace(createFixtureData()) });
        const key = { projectId: FIXTURE_PROJECT_ID, folderId: 'fld_car_rental', workspaceId: 'wks_ab12cd34' };
        const facts = new PlaceFacts(key, transport);
        await facts.status.refresh();
        const model = new PlaceChanges(facts, transport);
        model.readonlyTarget = true;
        await model.syncUncommitted(0);
        await new Promise(resolve => setTimeout(resolve, 0));
        let available = true;
        const commitGit = vi.fn(transport.commitGit.bind(transport));
        const discardGit = vi.fn(transport.discardGit.bind(transport));
        const workspace = {
            isAvailable: () => available,
            target: {
                projectId: key.projectId,
                spaceId: 'space',
                chatId: 'backend-chat',
                bindingChatId: 'native-chat',
                machineId: 'machine',
                place: {
                    folder: { id: key.folderId, path: '/remote' },
                    workspace: { id: key.workspaceId, path: '/remote/worktree' },
                },
                operations: ['chat-git-commit', 'chat-git-discard'],
                transport: { chatGitSelectedWrites: () => ({ commitGit, discardGit }) },
            },
        } as unknown as ChatWorkspaceScope;
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        const refresh = vi.fn();
        try {
            await act(async () => {
                root.render(<RoutedCommitBox workspace={workspace} model={model} refresh={refresh} />);
            });
            const row = container.querySelector('[role="row"][data-key]')!;
            expect(row).not.toBeNull();
            await act(async () => {
                row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
            });
            const action = document.querySelector('[role="menuitem"]')!;
            expect(action.textContent).toContain('Discard changes');
            await press(action);
            expect(confirmation.options?.context).toContain('/remote/worktree');
            available = !retired;
            if (retired) {
                await expect(confirmation.options!.discard()).rejects.toThrow('Selection changed');
                expect(discardGit).not.toHaveBeenCalled();
            } else {
                await act(async () => {
                    await confirmation.options!.discard();
                });
                expect(discardGit).toHaveBeenCalledTimes(1);
                const input = container.querySelector('textarea')!;
                await act(async () => {
                    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
                        input,
                        'Commit fixture changes'
                    );
                    input.dispatchEvent(new Event('input', { bubbles: true }));
                });
                await press(
                    [...container.querySelectorAll('button')].find(button =>
                        button.textContent?.includes('Commit selected files')
                    )!
                );
                expect(commitGit).toHaveBeenCalledTimes(1);
                expect(refresh).toHaveBeenCalled();
            }
        } finally {
            await act(async () => root.unmount());
            container.remove();
            confirmation.options = undefined;
        }
    }
);
