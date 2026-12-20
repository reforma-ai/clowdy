import { LanguageDescription } from '@codemirror/language';
import { languages } from '@codemirror/language-data';
import { tagHighlighter, tags } from '@lezer/highlight';

import styles from './codeLanguages.module.css';

import type { LanguageSupport } from '@codemirror/language';

type CodeLanguageResult = LanguageSupport | Promise<LanguageSupport | null> | null;

// Keep embedded styles and scripts in SVG and XML. "text" is the plain Markdown fence.
const languageAliases = new Map<string, string | null>([
    ['jsonc', 'json'],
    ['svg', 'html'],
    ['xml', 'html'],
    ['text', null],
]);

const pendingLoads = new WeakMap<LanguageDescription, Promise<LanguageSupport | null>>();

/** Share the pending result across callers and allow a later retry after a load failure. */
function loadLanguage(description: LanguageDescription | null): CodeLanguageResult {
    if (!description) {
        return null;
    }

    if (description.support) {
        return description.support;
    }

    let pending = pendingLoads.get(description);

    if (!pending) {
        pending = description
            .load()
            .catch(() => null)
            .finally(() => pendingLoads.delete(description));
        pendingLoads.set(description, pending);
    }

    return pending;
}

/** Language for a Markdown fence, including language names, aliases, and extensions. */
export function codeLanguage(name: string): CodeLanguageResult {
    const normalized = name.toLowerCase();
    const alias = languageAliases.get(normalized);

    if (alias === null) {
        return null;
    }

    const language = alias ?? normalized;

    return loadLanguage(
        LanguageDescription.matchLanguageName(languages, language, false) ??
            languages.find(description => description.extensions.includes(language)) ??
            null
    );
}

/** Language for a basename, including conventional names such as Dockerfile. */
export function fileCodeLanguage(filename: string): CodeLanguageResult {
    const extension = /\.([^.]+)$/.exec(filename)?.[1].toLowerCase();

    if (extension && languageAliases.has(extension)) {
        return codeLanguage(extension);
    }

    if (/\.zsh$|^\.(?:bashrc|bash_profile|bash_login|profile|zshrc|zprofile|zshenv|zlogin)$/i.test(filename)) {
        return codeLanguage('shell');
    }

    // The catalog's filename matcher only checks the last suffix.
    if (/(?:^|\.)cmake\.in$/i.test(filename)) {
        return codeLanguage('cmake');
    }

    return loadLanguage(
        LanguageDescription.matchFilename(languages, filename) ??
            LanguageDescription.matchFilename(languages, filename.toLowerCase())
    );
}

/** Syntax colors on Clowdy's semantic text tokens, for the Code view and rich text code blocks. */
export const codeHighlighter = tagHighlighter([
    {
        tag: [
            tags.keyword,
            tags.modifier,
            tags.controlKeyword,
            tags.operatorKeyword,
            tags.definitionKeyword,
            tags.moduleKeyword,
        ],
        class: styles.keyword,
    },
    { tag: [tags.string, tags.special(tags.string), tags.regexp, tags.character], class: styles.string },
    { tag: [tags.number, tags.bool, tags.null, tags.atom, tags.unit], class: styles.number },
    { tag: [tags.comment, tags.meta], class: styles.comment },
    {
        tag: [
            tags.function(tags.variableName),
            tags.function(tags.propertyName),
            tags.propertyName,
            tags.macroName,
            tags.special(tags.variableName),
        ],
        class: styles.function,
    },
    { tag: [tags.typeName, tags.className, tags.namespace, tags.self, tags.attributeName], class: styles.type },
    { tag: [tags.tagName, tags.invalid], class: styles.tag },
    { tag: tags.heading, class: styles.heading },
    { tag: tags.emphasis, class: styles.emphasis },
    { tag: tags.strong, class: styles.strong },
    { tag: tags.strikethrough, class: styles.strikethrough },
    { tag: [tags.link, tags.url], class: styles.link },
]);
