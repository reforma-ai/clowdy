import type { ReactNode } from 'react';

/** Lets the translated sentence place a link, shortcut, or other inline element. */
export function messageWithPart(format: (placeholder: string) => string, part: ReactNode) {
    const placeholder = '\uFFFC';
    const [before, after] = format(placeholder).split(placeholder);
    return (
        <>
            {before}
            {part}
            {after}
        </>
    );
}
