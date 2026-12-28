import { useEffect, useState } from 'react';

import { afterVisible } from './afterVisible';

/** True once `value` has stayed true for `ms` with the page on screen; false again as soon as it turns false. Keeps brief flaps off the screen. */
export function useLasting(value: boolean, ms: number): boolean {
    const [lasting, setLasting] = useState(false);
    useEffect(() => {
        if (!value) {
            setLasting(false);
            return;
        }
        return afterVisible(() => setLasting(true), ms);
    }, [value, ms]);
    return value && lasting;
}
