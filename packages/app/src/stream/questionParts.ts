import type { StreamItem, StreamItemBody } from '@clowdy/protocol';

type QuestionItem = StreamItem & { body: Extract<StreamItemBody, { kind: 'question' }> };

/** The question the run waits on: the newest one that has neither an answer nor a state (stopped, withdrawn, expired). */
export function openQuestion(items: readonly StreamItem[]): QuestionItem['body'] | undefined {
    return items.findLast(
        (item): item is QuestionItem =>
            item.body.kind === 'question' && item.body.answer === undefined && item.body.state === undefined
    )?.body;
}
