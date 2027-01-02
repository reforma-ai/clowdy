import { Button } from '@clowdy/components/Button';
import { PanelEmptyState, PanelLoadingState } from '@clowdy/components/Panel';
import { Scrollable } from '@clowdy/components/Scrollable';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import styles from './Automations.module.css';
import { type AutomationsFailure, failureOf } from './automationsApi';
import { useAutomations } from './context';

import type { AutomationStepLog } from '@clowdy/protocol';

const LIVE_MS = 2_000;
const TAIL = 2_000;

/** What a script printed, read from the device. It follows the end while the script works. */
export const StepLog = observer(function StepLog({
    machineId,
    runId,
    stepId,
    isWorking,
    finishedAt,
}: {
    machineId: string;
    runId: string;
    stepId: string;
    isWorking: boolean;
    /** A retry that was over between two reads of the run shows only in this. */
    finishedAt: number | undefined;
}) {
    const { store } = useAutomations();
    const [log, setLog] = useState<AutomationStepLog>();
    const [failure, setFailure] = useState<AutomationsFailure>();
    const [turn, setTurn] = useState(0);
    const viewport = useRef<HTMLDivElement>(null);
    const isAtEnd = useRef(true);

    useEffect(() => {
        let isOpen = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const read = async () => {
            if (timer && document.visibilityState === 'hidden') {
                timer = setTimeout(read, LIVE_MS);
                return;
            }
            try {
                const next = await store.api.stepLog(machineId, runId, stepId, TAIL);
                if (!isOpen) return;
                setLog(next);
                setFailure(undefined);
            } catch (error) {
                if (isOpen) setFailure(failureOf(error));
            }
            if (isOpen && isWorking) timer = setTimeout(read, LIVE_MS);
        };
        void read();
        return () => {
            isOpen = false;
            clearTimeout(timer);
        };
    }, [store, machineId, runId, stepId, isWorking, finishedAt, turn]);

    useLayoutEffect(() => {
        const element = viewport.current;
        if (element && isAtEnd.current) element.scrollTop = element.scrollHeight;
    }, [log?.content]);

    if (!log)
        return failure ? (
            <PanelEmptyState
                title={m.automation_log_failed()}
                description={failure.message}
                action={
                    <Button variant="bordered" onPress={() => setTurn(count => count + 1)}>
                        {m.desktop_retry()}
                    </Button>
                }
            />
        ) : (
            <PanelLoadingState label={m.automation_log_loading()} />
        );
    if (!log.content) return <PanelEmptyState label={m.automation_log_empty()} />;

    return (
        <Scrollable
            className={styles.log}
            containerRef={viewport}
            horizontal
            onScroll={() => {
                const element = viewport.current;
                if (element) isAtEnd.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
            }}
        >
            {/* biome-ignore lint/a11y/noNoninteractiveTabindex: A long log is scrolled with the keyboard. */}
            <pre className={styles.logText} tabIndex={0} aria-label={m.automation_log()}>
                {log.content}
            </pre>
        </Scrollable>
    );
});
