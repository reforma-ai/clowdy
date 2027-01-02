import { extractHtmlPreview, isHtmlPreview } from '@clowdy/protocol';
import { z } from 'zod';

import { messageWithFiles } from '../attachments/message';
import { withResultFiles } from '../engine/tool-result';
import { withIcons } from './preview-icons';
import { authorNote } from './prompts';
import { formatAutoAnswerNote } from './service';
import { defineTool } from './tool-kit';

import type { QuestionEntry, Run } from '@clowdy/protocol';
import type { ToolDefinition } from '../engine/types';
import type { AskQuestionPayload, ToolDeps } from './tool-kit';

export const ASK_USER = 'ask_user';

/** Whether a tool call is Clowdy's question tool. */
export function isQuestionTool(name: string): boolean {
    return name === ASK_USER;
}

const TRAILING_RECOMMENDED = /\s+\(recommended\)\s*$/i;

function normalizeOptionLabel(label: string, recommended?: boolean): { label: string; recommended?: boolean } {
    if (!TRAILING_RECOMMENDED.test(label)) return { label, recommended };
    const cleaned = label.replace(TRAILING_RECOMMENDED, '').trimEnd();
    return {
        label: cleaned || label,
        recommended: true,
    };
}

const PREVIEW_LIMIT = 40_000;

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\r\n]*)$/;

/** Whether a preview opens a top-level `clowdy-preview` fence (ignoring examples nested inside an outer code fence). */
function hasTopLevelPreviewFence(preview: string): boolean {
    let fence: { char: string; length: number } | undefined;

    for (const line of preview.split(/\r?\n/)) {
        if (fence) {
            const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
            if (close?.[0] === fence.char && close.length >= fence.length) fence = undefined;
            continue;
        }
        const opening = FENCE_OPEN.exec(line);
        if (!opening) continue;
        const marker = opening[1]!;
        const info = opening[2]!;
        if (marker[0] === '`' && info.includes('`')) continue;
        if (info.trim().split(/\s+/)[0]?.toLowerCase() === 'clowdy-preview') return true;
        fence = { char: marker[0]!, length: marker.length };
    }

    return false;
}

/** What an HTML preview may not hold: it is a fragment run in a frame without a network. */
function previewProblem(preview: string): string | undefined {
    const html = extractHtmlPreview(preview);
    if (html === undefined) {
        if (hasTopLevelPreviewFence(preview)) {
            return 'a clowdy-preview fence in preview must be the entire preview (one closed fence with no surrounding text)';
        }
        return undefined;
    }
    if (/<(?:!doctype|html|head|body)\b/i.test(html)) {
        return 'preview must be an HTML fragment, not a full document (no <html>, <head>, <body> or <!DOCTYPE>)';
    }
    if (/<script\b[^>]*\ssrc\s*=/i.test(html)) {
        return 'preview cannot load a script; write it inline in a <script> tag';
    }
    if (/<(?:link|meta|base|iframe|object|embed)\b/i.test(html)) {
        return 'preview must not load or embed anything (no <link>, <meta>, <base>, <iframe>, <object> or <embed>)';
    }
    return undefined;
}

const optionSchema = z.object({
    id: z.string().trim().min(1).describe('Unique option id'),
    label: z
        .string()
        .trim()
        .min(1)
        .describe('Option label shown to the user; do not append "(Recommended)" when using recommended: true'),
    description: z.string().optional().describe('One short sentence under the label: what this choice means or costs'),
    consequence: z.string().optional().describe('Alias for description'),
    recommended: z
        .boolean()
        .optional()
        .describe(
            'True on an option you recommend: shows a check mark beside it instead of writing "(Recommended)" in the label'
        ),
    preview: z
        .string()
        .max(PREVIEW_LIMIT)
        .superRefine((preview, ctx) => {
            const message = previewProblem(preview);
            if (message) ctx.addIssue({ code: 'custom', message });
        })
        .optional()
        .describe(
            'Optional, and most questions go without it: what this option looks like, for a choice the user can only make by eye (layouts, visual styles, charts, diagrams, or code side by side). Leave it out when words are enough. Give it to every option of the question, with the same content and size where possible. Uses the same visual blocks as chat replies — avoid ASCII box art for layouts or UI: fenced clowdy-ui (OpenDIL) for native Clowdy cards, tile grids, tables, charts, controls, or interactive widgets; fenced clowdy-preview or a raw HTML fragment starting with a tag for free-form UI mockups, colors, spacing, or custom scripts; fenced mermaid for diagrams; or fenced code for code. Cards stand side by side: HTML is laid out 480px wide and clowdy-ui 560px wide, scaled down to fit (and interactive at full width when opened), so draw few, large elements. HTML supports Tailwind v4 classes (dark: follows the theme) or inline styles, theme colors text, muted, border, surface, fill, accent, and accent-text (as classes like bg-surface, text-muted or variables like var(--surface)), Lucide icons <i data-lucide="search" class="size-4"></i>, and inline <script> without storage or network; no remote files, libraries, or full documents.'
        ),
});

const questionSchema = z.object({
    id: z.string().trim().min(1).describe('Unique question id'),
    label: z
        .string()
        .trim()
        .min(1)
        .regex(/^[^\r\n]+$/)
        .optional()
        .describe(
            'Optional short badge label shown above the question instead of Q1, Q2, etc. (for example "Q5", "Q3c", or a short name)'
        ),
    prompt: z
        .string()
        .trim()
        .min(1)
        .regex(/^[^\r\n]+$/)
        .describe('Short question heading'),
    description: z
        .string()
        .optional()
        .describe(
            'Context in Markdown, when needed (supports the same blocks as chat replies: code, Mermaid, clowdy-ui, and clowdy-preview)'
        ),
    options: z.array(optionSchema).min(1),
    multiSelect: z.boolean().optional().describe('Allow selecting more than one option'),
});

const askUserSchema = z
    .object({
        questions: z.array(questionSchema).min(1).describe('All independent questions in this round'),
    })
    .superRefine((input, ctx) => {
        const questionIds = new Set<string>();

        for (const [questionIndex, question] of input.questions.entries()) {
            if (questionIds.has(question.id)) {
                ctx.addIssue({
                    code: 'custom',
                    message: `Duplicate question id "${question.id}"`,
                    path: ['questions', questionIndex, 'id'],
                });
            } else {
                questionIds.add(question.id);
            }

            const optionIds = new Set<string>();

            for (const [optionIndex, option] of question.options.entries()) {
                if (optionIds.has(option.id)) {
                    ctx.addIssue({
                        code: 'custom',
                        message: `Duplicate option id "${option.id}" in question "${question.id}"`,
                        path: ['questions', questionIndex, 'options', optionIndex, 'id'],
                    });
                } else {
                    optionIds.add(option.id);
                }
            }
        }
    });

type OptionInput = z.infer<typeof optionSchema>;

/** The HTML previews that have a place for an icon, with it drawn. */
async function previewsWithIcons(options: readonly OptionInput[]): Promise<Map<OptionInput, string>> {
    const drawn = options.filter(option => option.preview?.includes('data-lucide') && isHtmlPreview(option.preview));
    const previews = await withIcons(drawn.map(option => option.preview!));

    return new Map(drawn.map((option, index) => [option, previews[index]!]));
}

function resolveSingleOption(question: QuestionEntry, raw: string): string {
    if (question.multiSelect) return raw;
    return question.options.find(candidate => candidate.id === raw)?.label ?? raw;
}

/** Orchestrators in the default mode ask the user through a question card and wait for the answer. */
export function askUserTool({ runs, pauseQuestion, directQuestionDefault }: ToolDeps, run: Run): ToolDefinition {
    return defineTool(
        ASK_USER,
        'Asks all independent questions in one card and waits for the answers. Ask dependent questions in a later call. Offer concrete options, mark your recommendation with recommended: true, and set multiSelect when several options can apply. Most questions need words only; a preview is for the rare choice that has to be made by eye. Decide routine matters yourself.',
        askUserSchema,
        async (input, signal, directQuestion) => {
            const previews = await previewsWithIcons(input.questions.flatMap(question => question.options));
            const normalized: QuestionEntry[] = input.questions.map(question => ({
                id: question.id,
                ...(question.label && { label: question.label }),
                prompt: question.prompt,
                ...(question.description && { description: question.description }),
                ...(question.multiSelect && { multiSelect: true }),
                options: question.options.map(option => {
                    const description = option.description ?? option.consequence;
                    const normalizedOption = normalizeOptionLabel(option.label, option.recommended);
                    return {
                        id: option.id,
                        label: normalizedOption.label,
                        ...(description && { description }),
                        ...(normalizedOption.recommended && { recommended: true }),
                        ...(option.preview?.trim() && { preview: previews.get(option) ?? option.preview }),
                    };
                }),
            }));
            const first = normalized[0]!;
            const recommended = first.options.find(option => option.recommended)?.id;
            const payload: AskQuestionPayload = {
                title: first.prompt,
                ...(first.description && { description: first.description }),
                options: first.options,
                ...(recommended && { recommended }),
                questions: normalized,
            };

            if (pauseQuestion && (directQuestion ?? directQuestionDefault ?? true)) {
                pauseQuestion(run.id, payload);
                return await new Promise<never>((_, reject) => {
                    if (signal.aborted) reject(signal.reason);
                    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
                });
            }

            const { words, files, byQuestion, note, autoAnsweredAfterMinutes, answeredBy } = await runs.ask(
                run.id,
                payload,
                signal
            );
            const answers: Record<string, string> = {};
            const allFiles = byQuestion
                ? normalized.flatMap(q => [
                      ...(byQuestion[q.id]?.files ?? []),
                      ...(byQuestion[q.id]?.note?.files ?? []),
                  ])
                : files;

            for (const question of normalized) {
                const entry =
                    byQuestion?.[question.id] ??
                    (normalized.length === 1 ? { words, files } : { words: '', files: [] });
                const resolved = resolveSingleOption(question, entry.words);
                const baseAnswer = messageWithFiles(resolved, entry.files);
                const entryNote = entry.note
                    ? `Note: ${messageWithFiles(entry.note.text, entry.note.files)}`
                    : undefined;
                answers[question.prompt] = entryNote ? `${baseAnswer}\n${entryNote}` : baseAnswer;
            }

            const answer =
                normalized.length === 1
                    ? answers[first.prompt]!
                    : normalized.map(q => `${q.prompt}: ${answers[q.prompt]}`).join('\n\n');

            const autoNote =
                autoAnsweredAfterMinutes !== undefined ? formatAutoAnswerNote(autoAnsweredAfterMinutes) : undefined;
            const noteSection = note ? `Additional comment:\n${messageWithFiles(note.text, note.files)}` : undefined;
            const suffix = [autoNote, noteSection, answeredBy && authorNote(answeredBy, 'answer')]
                .filter(Boolean)
                .join('\n\n');

            // What the person put beside their words is read as a message's files are: after a blank line, or alone when they wrote nothing.
            return withResultFiles(
                {
                    answer: suffix ? `${answer}\n\n${suffix}` : answer,
                    answers,
                },
                note ? [...allFiles, ...note.files] : allFiles
            );
        },
        { mcpMeta: { 'anthropic/alwaysLoad': true } }
    );
}
