import { compile } from 'tailwindcss';
import preflight from 'tailwindcss/preflight.css?raw';
import theme from 'tailwindcss/theme.css?raw';

import { PREVIEW_COLORS } from './optionPreview';

// Loaded only when a preview has classes (`OptionPreviews.tsx`): Tailwind's own engine, so a class means what the agent knows it to mean. Nothing comes from the network.

const SOURCE = `
@layer theme, base, components, utilities;
@layer theme { ${theme} }
@layer base {
    ${preflight}
    *, ::before, ::after { border-color: var(--border); }
}
@theme inline { ${PREVIEW_COLORS.map(([name]) => `--color-${name.slice(2)}: var(${name});`).join(' ')} }
@custom-variant dark (&:where(.dark, .dark *));
@layer utilities { @tailwind utilities; }
`;

let compiler: ReturnType<typeof compile> | undefined;

/** The rules of the classes in `html`. The colours an HTML preview can name are colours of Tailwind too (`bg-surface`, `text-muted`), and `dark:` follows the app's theme. */
export async function previewCss(html: string): Promise<string> {
    compiler ??= compile(SOURCE);
    const { build } = await compiler;
    const { body } = new DOMParser().parseFromString(html, 'text/html');
    const classes = [...body.querySelectorAll('[class]')].flatMap(element => [...element.classList]);
    // A script names classes in strings; what is not one makes no rule.
    const words = html.split(/[\s"'`]+/);

    return build([...new Set([...classes, ...words])]);
}
