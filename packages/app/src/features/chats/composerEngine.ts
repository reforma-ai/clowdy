import { observable, runInAction } from 'mobx';
import { useLayoutEffect } from 'react';

/** The provider that the model picker of each open message box holds, by the chat's id or `newChatDraftKey`. */
const engines = observable.map<string, string>();

/** Tells the rest of the window which provider the next message of a box goes to. Without a key, as in the box of an edit, it says nothing. */
export function useReportComposerEngine(key: string | undefined, engine: string | undefined): void {
    useLayoutEffect(() => {
        if (!key || !engine) return;

        runInAction(() => engines.set(key, engine));

        return () => runInAction(() => void engines.delete(key));
    }, [key, engine]);
}

/** The provider picked in the message box of a chat or of the new-chat page, while that box is on the page. */
export const composerEngine = (key: string): string | undefined => engines.get(key);
