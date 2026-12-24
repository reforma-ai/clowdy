/// <reference types="node" />

import { readFile, writeFile } from 'node:fs/promises';

type MessageVariant = { declarations?: string[] };
type CatalogMessage = string | MessageVariant[];

function requiredInputs(message: CatalogMessage): string[] {
    const names =
        typeof message === 'string'
            ? Array.from(message.matchAll(/(?<!\\)\{\s*(\w+)\s*\}/g), match => match[1]!)
            : message
                  .flatMap(variant => variant.declarations ?? [])
                  .flatMap(declaration => /^input\s+(\w+)/.exec(declaration)?.[1] ?? []);
    return [...new Set(names)];
}

// Keep dynamic daemon lookups confined to this catalog so bundlers can drop unrelated messages.
const source = await readFile(new URL('../messages/daemon/en.json', import.meta.url), 'utf8');
const catalog = JSON.parse(source) as Record<string, CatalogMessage>;
const entries = Object.entries(catalog).filter(([key]) => key !== '$schema');
const keys = entries.map(([key]) => key);
const lookup = entries.map(([key, message]) => {
    return `    ${key}: { format: ${key}, inputs: ${JSON.stringify(requiredInputs(message))} },`;
});

// Paraglide removes files it does not generate from its output directory.
const output = new URL('../src/daemon-messages.generated.ts', import.meta.url);
const contents = `import {\n    ${keys.join(',\n    ')},\n} from './generated/messages.js';\n\nexport const daemonMessages = {\n${lookup.join('\n')}\n} as const;\n`;
const previous = await readFile(output, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
});

// Building the Linux server from Clowdy Dev also generates messages. A redundant write reloads the desktop window.
if (contents !== previous) await writeFile(output, contents);
