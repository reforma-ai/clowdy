import { useEffect, useState } from 'react';

import { afterVisible } from './afterVisible';

/**
 * True once `value` has stayed true for `ms` with the page on screen; false again as soon as it turns false. Keeps brief flaps off the screen.
 * Another `subject` starts the wait over: what lasted belonged to the one before.
 */
export function useLasting(value: boolean, ms: number, subject?: unknown): boolean {
    const [lasting, setLasting] = useState<{ subject: unknown }>();
    useEffect(() => {
        setLasting(undefined);
        if (!value) return;
        return afterVisible(() => setLasting({ subject }), ms);
    }, [value, ms, subject]);
    return value && lasting !== undefined && lasting.subject === subject;
}
