import { useEffect, useState } from 'react';

/** True once `value` has stayed true for `ms`; false again as soon as it turns false. Keeps brief flaps off the screen. */
export function useLasting(value: boolean, ms: number): boolean {
    const [lasting, setLasting] = useState(false);
    useEffect(() => {
        if (!value) {
            setLasting(false);
            return;
        }
        const timer = setTimeout(() => setLasting(true), ms);
        return () => clearTimeout(timer);
    }, [value, ms]);
    return value && lasting;
}
