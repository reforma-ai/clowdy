import { Modal } from '@clowdy/components/Modal';

import { basename } from '../../paths';
import { type SaveAnswer, SavePrompt } from './SavePrompt';

import type { TextDocument } from '../../documents/TextDocument';
import type { FileManager } from '../../FileManager';

/** Asks whether to save before closing; `null` means cancel. */
function askToSave(name: string, canSave: boolean): Promise<SaveAnswer | null> {
    return new Promise(resolve => {
        let answer: SaveAnswer | null = null;

        Modal.create({
            shadow: true,
            width: 400,
            clickOut: true,
            closeOnEscape: true,
            closeButton: false,
            component: (
                <SavePrompt
                    name={name}
                    canSave={canSave}
                    onAnswer={value => {
                        answer = value;
                    }}
                />
            ),
            onClose: () => resolve(answer),
        });
    });
}

/** Closes a tab, asking first about unsaved edits. Resolves `false` when it stays open: the question was cancelled, or the save failed. */
export async function closeTab(manager: FileManager, document: TextDocument): Promise<boolean> {
    if (document.dirty) {
        const answer = await askToSave(basename(document.path), !manager.readonly);

        if (!answer || (answer === 'save' && !(await document.save()))) {
            return false;
        }
    }

    manager.close(document.path);

    return true;
}

/** Closes tabs one after another, asking about each with unsaved edits; the first one that stays open leaves the rest open too. */
export async function closeTabs(manager: FileManager, documents: readonly TextDocument[]): Promise<void> {
    for (const document of documents) {
        // A question about an earlier tab leaves time for this one to close by itself.
        if (manager.tabs.documents.includes(document) && !(await closeTab(manager, document))) {
            return;
        }
    }
}
