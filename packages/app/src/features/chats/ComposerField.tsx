import { type ComposerDoc, RichInput, type RichInputHandle, type RichInputProps } from '@clowdy/components/RichInput';
import { type Ref, type RefObject, useLayoutEffect } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { type DocBox, useShownDoc } from './composerDocBox';
import { usePromptSuggestion } from './usePromptSuggestion';

import type { Run } from '@clowdy/protocol';

export interface ComposerFieldProps extends Omit<RichInputProps, 'value' | 'suggestion' | 'ref'> {
    /** Where the words are held: the field draws them, and draws itself again for each change. */
    docBox: DocBox;
    /** The key the words are kept under (see `Composer`) and the new-chat page's saved words, when it has any. */
    docKey: string;
    pageDoc?: ComposerDoc;
    /** The orchestrator the next message is a reply to, which the prediction of the next message comes from. */
    run: Run | undefined;
    /** Everything but the field being empty that lets a prediction show; the field knows its own words. */
    suggestionAllowed: boolean;
    /** Takes the function that dismisses the prediction, for an edit that does not come from the field. */
    dismissRef: RefObject<(() => void) | undefined>;
    ref?: Ref<RichInputHandle>;
}

/**
 * The text field of the message box, with what depends on its words and nothing else: the words are held outside the box (`DocBox`), so a letter draws
 * this and not the model, the line under the card or the queue. The prediction of the next message is read here for the same reason: it shows while
 * the field is empty and is dismissed by the first edit.
 */
export function ComposerField({
    docBox,
    docKey,
    pageDoc,
    run,
    suggestionAllowed,
    dismissRef,
    ref,
    ...input
}: ComposerFieldProps) {
    const transport = usePlaceTransport();
    const doc = useShownDoc(docBox, docKey, pageDoc);
    const empty = doc.content?.length === 1 && doc.content[0]?.type === 'paragraph' && !doc.content[0].content?.length;
    const { suggestion, dismiss } = usePromptSuggestion(transport, run, suggestionAllowed && empty);

    useLayoutEffect(() => {
        dismissRef.current = dismiss;
    });

    return <RichInput ref={ref} value={doc} suggestion={suggestion} {...input} />;
}
