import { useMediaQuery } from '@clowdy/lib';
import { useLayoutEffect, useRef, useState } from 'react';

/** The lifetime of an Info row: exiting rows stay only long enough to animate out. */
type MotionRow<T> = { key: string; item: T; phase: 'enter' | 'exit' | 'stable' };
// Matches --transition-duration-fast in the row animation.
const EXIT_MS = 150;

export function useSummaryListMotion<T>(items: T[], keyOf: (item: T) => string) {
    const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
    const listRef = useRef<HTMLDivElement>(null);
    const current = new Map(items.map(item => [keyOf(item), item]));
    const signature = JSON.stringify([...current.keys()]);
    const [rows, setRows] = useState<MotionRow<T>[]>(() =>
        items.map(item => ({ key: keyOf(item), item, phase: 'stable' }))
    );
    const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
    const rowsRef = useRef(rows);
    rowsRef.current = rows.map(row => ({ ...row, item: current.get(row.key) ?? row.item }));
    const currentRef = useRef(current);
    currentRef.current = current;

    useLayoutEffect(() => {
        const next = currentRef.current;
        // Move focus before a removed row becomes inert or leaves the DOM.
        const active = document.activeElement as HTMLElement | null;
        const activeRow = active?.closest<HTMLElement>('[data-summary-row-key]');
        if (activeRow && listRef.current?.contains(activeRow) && !next.has(activeRow.dataset.summaryRowKey!)) {
            const replacement = [...listRef.current.querySelectorAll<HTMLElement>('[data-summary-row-key]')].find(
                row =>
                    next.has(row.dataset.summaryRowKey!) && !row.inert && row.getAttribute('aria-disabled') !== 'true'
            );
            // The agents group can disappear after its last row exits, so use the
            // persistent summary rather than a group that will itself unmount.
            const target = replacement ?? listRef.current.closest<HTMLElement>('[data-summary-content]');
            target?.focus({ preventScroll: true });
        }
        const previous = rowsRef.current;
        const previousByKey = new Map(previous.map(row => [row.key, row]));
        const present: MotionRow<T>[] = [...next].map(([key, item]) => {
            const before = previousByKey.get(key);
            const timer = timers.current.get(key);
            if (timer) clearTimeout(timer);
            timers.current.delete(key);
            return { key, item, phase: !before || before.phase === 'exit' ? 'enter' : before.phase };
        });
        if (reduced) {
            for (const timer of timers.current.values()) clearTimeout(timer);
            timers.current.clear();
        } else {
            // Keep removed rows in their old position while they shrink out.
            previous.forEach((row, index) => {
                if (next.has(row.key)) return;
                present.splice(Math.min(index, present.length), 0, { ...row, phase: 'exit' });
                if (!timers.current.has(row.key)) {
                    timers.current.set(
                        row.key,
                        setTimeout(() => {
                            timers.current.delete(row.key);
                            setRows(rows =>
                                rows.filter(candidate => candidate.key !== row.key || candidate.phase !== 'exit')
                            );
                        }, EXIT_MS)
                    );
                }
            });
        }
        setRows(present);
    }, [signature, reduced]);

    useLayoutEffect(() => {
        for (const row of listRef.current?.querySelectorAll<HTMLElement>('[data-summary-row-key]') ?? []) {
            const exiting = !currentRef.current.has(row.dataset.summaryRowKey!);
            row.inert = exiting;
            if (exiting) row.setAttribute('aria-hidden', 'true');
            else row.removeAttribute('aria-hidden');
        }
    });

    useLayoutEffect(
        () => () => {
            for (const timer of timers.current.values()) clearTimeout(timer);
            timers.current.clear();
        },
        []
    );

    return {
        listRef,
        rows: rows.map(row => ({ ...row, item: current.get(row.key) ?? row.item })),
    };
}
