import * as m from '@clowdy/i18n/messages';

import type { Attachment, StreamItemBody } from '@clowdy/protocol';

export type QuestionBody = Extract<StreamItemBody, { kind: 'question' }>;

/** The row with the field for the person's own words; an option's id is a slug, so it never meets this one. */
export const CUSTOM_ID = '~custom';

export interface NormalizedOption {
    id: string;
    label: string;
    description?: string;
    recommended: boolean;
    /** What the option would look like, as Markdown or an HTML fragment. */
    preview?: string;
}

export interface NormalizedQuestion {
    id: string;
    label?: string;
    prompt: string;
    description?: string;
    options: NormalizedOption[];
    multiSelect: boolean;
    otherHint?: string;
}

const TRAILING_ASIDE = /^(.*\S)\s+\(([^)]+)\)\s*([.:!?…]?)\s*$/;
const MULTI_SELECT_NOTE = 'Select all that apply';

function isOtherInstruction(text: string): boolean {
    return /^\s*(or\s+)?other\b/i.test(text);
}

function exampleFrom(text: string): string | undefined {
    const match = text.match(/\be\.g\.\s*(.+)$/i);
    if (!match) return undefined;
    const example = match[1].trim().replace(/[.\s]+$/, '');
    return example || undefined;
}

function otherHintFor(prompt: string): string | undefined {
    const match = prompt.match(TRAILING_ASIDE);
    return match && isOtherInstruction(match[2]) ? exampleFrom(match[2]) : undefined;
}

/** Keep the question as written, except for a trailing instruction that belongs in the Other field. */
export function askQuestionCopy(prompt: string, multiSelect = false): { title: string; note?: string } {
    const match = prompt.match(TRAILING_ASIDE);
    const title = match && isOtherInstruction(match[2]) ? `${match[1]}${match[3]}` : prompt;

    return { title, note: multiSelect ? MULTI_SELECT_NOTE : undefined };
}

/** Grey text in the Other field: the model's example, else the field's default. */
export function askFieldPlaceholder(question: Pick<NormalizedQuestion, 'otherHint'>): string {
    return question.otherHint ? `e.g. ${question.otherHint}` : m.desktop_conversation_write_it_here();
}

/** Badge shown above a question: the model's explicit `label`, else `Q1`, `Q2`, ... when a card has several questions. */
export function questionBadgeLabel(
    question: Pick<NormalizedQuestion, 'label'>,
    index: number,
    total: number
): string | undefined {
    if (question.label) return question.label;
    return total > 1 ? `Q${index + 1}` : undefined;
}

/** Normalizes both multi-question and legacy single-question stream items into a uniform list. */
export function normalizeQuestions(question: QuestionBody): NormalizedQuestion[] {
    if (question.questions?.length) {
        return question.questions.map(entry => {
            const label = entry.label?.trim();
            return {
                id: entry.id,
                ...(label && { label }),
                prompt: entry.prompt,
                ...(entry.description && { description: entry.description }),
                multiSelect: entry.multiSelect === true,
                otherHint: otherHintFor(entry.prompt),
                options: entry.options.map(option => ({
                    id: option.id,
                    label: option.label,
                    ...((option.description ?? option.consequence) && {
                        description: option.description ?? option.consequence,
                    }),
                    recommended: option.recommended === true || question.recommended === option.id,
                    ...(option.preview && { preview: option.preview }),
                })),
            };
        });
    }

    return [
        {
            id: question.questionId,
            prompt: question.title,
            ...(question.description && { description: question.description }),
            multiSelect: false,
            otherHint: otherHintFor(question.title),
            options: question.options.map(option => ({
                id: option.id,
                label: option.label,
                ...((option.description ?? option.consequence) && {
                    description: option.description ?? option.consequence,
                }),
                recommended: option.recommended === true || question.recommended === option.id,
                ...(option.preview && { preview: option.preview }),
            })),
        },
    ];
}

/**
 * Initial selection per question:
 * - choices start unselected so every question clearly awaits the user's pick (recommended options keep their check mark);
 * - questions with no choices (`options.length === 0`) start on `CUSTOM_ID` so the text field is ready.
 */
export function preferredSelection(
    questions: readonly NormalizedQuestion[],
    selected: Record<string, string[] | undefined>
): Record<string, string[]> {
    const next: Record<string, string[]> = {};

    for (const question of questions) {
        const current = selected[question.id];

        if (current !== undefined) {
            next[question.id] = current;
        } else {
            next[question.id] = question.options.length === 0 ? [CUSTOM_ID] : [];
        }
    }

    return next;
}

export interface ResolvedQuestionAnswer {
    answer: string;
    attachmentIds?: string[];
}

/** Resolves one question's selection and optional custom input into a submittable answer, or `undefined` if incomplete. */
export function resolveQuestionAnswer(
    question: NormalizedQuestion,
    selectedIds: readonly string[],
    ownTaken: { answer: string; attachmentIds?: string[] } | undefined
): ResolvedQuestionAnswer | undefined {
    const customPicked = selectedIds.includes(CUSTOM_ID);

    if (!question.multiSelect) {
        if (customPicked) {
            if (!ownTaken) return undefined;
            const trimmed = ownTaken.answer.trim();
            const attachmentIds = ownTaken.attachmentIds;
            if (!trimmed && !attachmentIds?.length) return undefined;
            return { answer: trimmed, ...(attachmentIds?.length && { attachmentIds }) };
        }
        const chosen = question.options.find(option => option.id === selectedIds[0]);
        return chosen ? { answer: chosen.label } : undefined;
    }

    const labels = question.options.filter(option => selectedIds.includes(option.id)).map(option => option.label);
    const customWords = customPicked && ownTaken ? ownTaken.answer.trim() : '';
    const attachmentIds = customPicked && ownTaken?.attachmentIds?.length ? ownTaken.attachmentIds : undefined;

    if (customWords) labels.push(customWords);

    const joined = labels.join(', ');
    if (!joined && !attachmentIds?.length) return undefined;

    return { answer: joined, ...(attachmentIds && { attachmentIds }) };
}

/** Reverse-parses a stored answer back into picked option ids and custom text for the answered view. */
export function askAnswerSelection(
    question: NormalizedQuestion,
    answer: string,
    attachments: readonly Attachment[] = []
): { ids: string[]; customText: string } {
    if (!question.multiSelect) {
        if (!answer && attachments.length > 0) {
            return { ids: [CUSTOM_ID], customText: '' };
        }

        const match = answer
            ? question.options.find(option => option.label === answer || option.id === answer)
            : undefined;

        if (match) {
            return { ids: [match.id], customText: '' };
        }

        return { ids: [CUSTOM_ID], customText: answer };
    }

    let rest = answer;
    const picked = new Set<string>();

    // Longest label first so one option label containing another is matched whole.
    for (const option of [...question.options].sort((a, b) => b.label.length - a.label.length)) {
        const escaped = option.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const entry = new RegExp(`(^|, )${escaped}(?=, |$)`);
        const match = entry.exec(rest);

        if (match) {
            rest = (rest.slice(0, match.index) + rest.slice(match.index + match[0].length)).replace(/^, /, '');
            picked.add(option.id);
        }
    }

    const ids = question.options.filter(option => picked.has(option.id)).map(option => option.id);

    if (rest || attachments.length > 0) {
        ids.push(CUSTOM_ID);
    }

    return { ids, customText: rest };
}
