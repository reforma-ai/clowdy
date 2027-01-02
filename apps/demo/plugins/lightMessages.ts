/*
 * The interface in English alone, with the other languages in a file each. The compiled catalogs have every language in every message, which was a tenth of the first
 * download. `runtime/languages.ts` loads a language when it is chosen, and a message is in English until then.
 */

import { parseAst } from 'vite';

import type { Plugin } from 'vite';

const MESSAGE = /\/i18n\/src\/generated\/messages\/(?!_index)([^/]+)\.js$/;

interface Branch {
    locale: string;
    start: number;
    end: number;
    /** What the message does in this language. */
    body: string;
}

/** The parts of a message as Paraglide writes it: `if (locale === "es") return …`, or a block, for each language but English. */
function branchesOf(code: string): Branch[] {
    const branches: Branch[] = [];

    JSON.stringify(parseAst(code), (_key, node) => {
        if (
            node?.type === 'IfStatement' &&
            node.test.type === 'BinaryExpression' &&
            node.test.left.type === 'Identifier' &&
            node.test.left.name === 'locale'
        )
            branches.push({
                locale: node.test.right.value,
                start: node.start,
                end: node.end,
                body: code.slice(node.consequent.start, node.consequent.end),
            });

        return typeof node === 'bigint' ? String(node) : node;
    });

    return branches.sort((one, other) => one.start - other.start);
}

/** One message without its translations, and the code of each of them. */
export function splitMessage(code: string): { name?: string; code: string; translations: Record<string, string> } {
    const name = /^export const (\w+) = /m.exec(code)?.[1];
    const branches = name === undefined ? [] : branchesOf(code);
    let light = code;

    for (const { start, end } of branches.toReversed()) light = light.slice(0, start) + light.slice(end);

    // The choice of the language is in one place: there are thousands of messages.
    if (branches.length > 0)
        light = light.replace(
            /\(\((\w+)( = \{\})?, options = \{\}\) => \{\n(\tvoid inputs;\n)?\tconst locale = .*$/m,
            (_all, inputs: string) =>
                `((${inputs}, options) => {\n\tconst translated = globalThis.clowdyDemoTranslate?.('${name}', ${inputs}, options); if (translated !== undefined) return translated;`
        );

    return { name, code: light, translations: Object.fromEntries(branches.map(({ locale, body }) => [locale, body])) };
}

export function lightMessages(): Plugin {
    const known = new Map<string, { name: string; translations: Record<string, string> }>();

    return {
        name: 'clowdy-demo:light-messages',
        apply: 'build',
        buildStart() {
            known.clear();
        },
        transform(code, id) {
            if (!MESSAGE.test(id)) return;

            const { name, code: light, translations } = splitMessage(code);

            if (/\blocale\b(?!\?)/.test(light.replace(/\/\*[\s\S]*?\*\//g, '')))
                this.error(`${name} is not written the way this plugin expects`);
            if (name !== undefined) known.set(id, { name, translations });

            return { code: light, map: null };
        },
        generateBundle(_options, bundle) {
            if (![...known.values()].some(({ translations }) => Object.keys(translations).length > 0))
                this.error('No message has a translation, so they are not written the way this plugin expects');

            const files: Record<string, string[]> = {};

            for (const chunk of Object.values(bundle)) {
                if (chunk.type !== 'chunk') continue;

                for (const [id, { renderedLength }] of Object.entries(chunk.modules)) {
                    const message = known.get(id);
                    if (!message || renderedLength === 0) continue;

                    for (const [locale, body] of Object.entries(message.translations))
                        (files[locale] ??= []).push(
                            `${message.name}: i => ${body.startsWith('{') ? body : `{ ${body} }`},`
                        );
                }
            }

            for (const [locale, messages] of Object.entries(files))
                this.emitFile({
                    type: 'asset',
                    fileName: `messages/${locale}.js`,
                    source: `export default registry => ({\n${messages.join('\n')}\n});\n`,
                });
        },
    };
}
