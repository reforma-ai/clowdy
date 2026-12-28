import { useEffect, useState } from 'react';

const read = () => typeof document !== 'undefined' && document.documentElement.classList.contains('dark');

/** Whether the dark theme is on, for content that cannot follow the design tokens by itself (a rendered diagram, a framed page). */
export function useDarkTheme(): boolean {
    const [dark, setDark] = useState(read);

    useEffect(() => {
        const observer = new MutationObserver(() => setDark(read()));
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
        return () => observer.disconnect();
    }, []);

    return dark;
}
