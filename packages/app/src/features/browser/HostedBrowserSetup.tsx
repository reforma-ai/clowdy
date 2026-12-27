import { Alert, AlertAction, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { PanelLoadingState } from '@clowdy/components/Panel';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { AttentionCircle } from '@clowdy/icons/14';
import { BrowserChrome } from '@clowdy/icons/assets';
import { lazy, Suspense, useEffect, useId, useRef, useState } from 'react';

import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import styles from './HostedBrowserSetup.module.css';

import type { HostedBrowserSetup as Setup } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

// xterm comes with it, so it is loaded when an installation is first shown.
const OperationDialog = lazy(() =>
    import('../settings/providers/OperationDialog').then(module => ({ default: module.OperationDialog }))
);

const POLL_INTERVAL_MS = 1000;

export type HostedBrowserSetupTransport = Transport &
    Required<Pick<Transport, 'getHostedBrowserSetup' | 'installHostedBrowser'>>;

export function canSetUpHostedBrowser(transport: Transport): transport is HostedBrowserSetupTransport {
    return !!transport.getHostedBrowserSetup && !!transport.installHostedBrowser;
}

const isRunning = (setup: Setup | undefined) => setup?.maintenance?.state === 'running';
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Follows the browser installation of one device while its page waits for it. `onInstalled` is told once, and `byRequest` says whether the user started the installation here. Leaving
 * the page stops only the following: the device goes on, and a later visit finds the same installation.
 */
function useHostedBrowserSetup(transport: HostedBrowserSetupTransport, onInstalled: (byRequest: boolean) => void) {
    const [setup, setSetup] = useState<Setup>();
    const [error, setError] = useState<string>();
    const [starting, setStarting] = useState(false);
    // Each turn is one read; a running installation asks for the next one.
    const [turn, setTurn] = useState(0);
    const latest = useRef<Setup>(undefined);
    const requested = useRef(false);
    const busy = useRef(false);
    const mounted = useRef(false);
    const installed = useRef(onInstalled);
    installed.current = onInstalled;

    const accept = (next: Setup, expected: boolean) => {
        latest.current = next;
        setSetup(next);
        // The device keeps the result of an installation, so none means it restarted meanwhile.
        const lost = expected && !next.installed && (!next.maintenance || next.maintenance.state === 'done');
        setError(lost ? m.desktop_installation_did_not_finish() : undefined);
        if (next.installed && !isRunning(next)) installed.current(requested.current);
    };

    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);

    useEffect(() => {
        const controller = new AbortController();
        const following = isRunning(latest.current);
        const read = async () => {
            try {
                const next = await transport.getHostedBrowserSetup(controller.signal);
                if (!controller.signal.aborted) accept(next, following);
            } catch (error) {
                if (!controller.signal.aborted) setError(messageOf(error));
            }
            if (!controller.signal.aborted && isRunning(latest.current)) setTurn(current => current + 1);
        };
        const timer = following ? setTimeout(() => void read(), POLL_INTERVAL_MS) : undefined;
        if (!following) void read();
        return () => {
            controller.abort();
            clearTimeout(timer);
        };
    }, [transport, turn]);

    return {
        setup,
        error,
        starting,
        read() {
            setError(undefined);
            setTurn(current => current + 1);
        },
        /** Answers whether the device took the request. */
        async install(): Promise<boolean> {
            if (busy.current || isRunning(latest.current)) return true;
            busy.current = true;
            requested.current = true;
            setStarting(true);
            setError(undefined);
            try {
                const next = await transport.installHostedBrowser();
                if (mounted.current) accept(next, true);
                return true;
            } catch (error) {
                if (mounted.current) setError(messageOf(error));
                return false;
            } finally {
                busy.current = false;
                if (mounted.current) {
                    setStarting(false);
                    if (isRunning(latest.current)) setTurn(current => current + 1);
                }
            }
        },
    };
}

export interface HostedBrowserSetupProps {
    transport: HostedBrowserSetupTransport;
    /** Whether the page may open by itself when the browser turns out to be installed already. An installation the user started here always opens it. */
    opensByItself: boolean;
    /** The browser is installed: open the page the user asked for. */
    onInstalled: () => void;
    /** The user asked to try the page again. */
    onRetry: () => void;
}

/** In place of a page the device has no browser to open: the installation, which starts only when the user asks, its terminal and its failure. */
export function HostedBrowserSetup({ transport, opensByItself, onInstalled, onRetry }: HostedBrowserSetupProps) {
    /** Unset until the output is first asked for, so the terminal's code is loaded only then. */
    const [showOutput, setShowOutput] = useState<boolean>();
    const titleId = useId();
    const { setup, error, starting, read, install } = useHostedBrowserSetup(transport, byRequest => {
        if (byRequest || opensByItself) onInstalled();
    });
    const maintenance = starting ? undefined : setup?.maintenance;
    const running = starting || maintenance?.state === 'running';
    const failed = !setup?.installed && maintenance?.state === 'failed' ? maintenance : undefined;
    const problem = starting ? undefined : (error ?? failed?.message);

    if (!setup && !error) return <PanelLoadingState />;

    const start = async () => {
        setShowOutput(true);
        if (!(await install())) setShowOutput(false);
    };

    let title = m.desktop_connections_hosted_browser_missing();
    let description: string | undefined;
    let action = { label: m.desktop_try_again(), onPress: setup ? onRetry : read };
    if (running) {
        title = m.desktop_connections_hosted_browser_installing();
        description = m.desktop_connections_hosted_browser_installing_description();
        action = { label: m.desktop_workspace_show_output(), onPress: () => setShowOutput(true) };
    } else if (setup?.installed) {
        title = m.desktop_connections_hosted_browser_still_missing();
    } else if (setup?.canInstall) {
        description = m.desktop_connections_hosted_browser_missing_description();
        action = {
            label: problem ? m.desktop_try_again() : m.desktop_connections_hosted_browser_install_action(),
            onPress: () => void start(),
        };
    } else if (setup) {
        description = m.desktop_connections_hosted_browser_manual_description();
    }

    return (
        <section className={styles.root} role="status" aria-labelledby={titleId}>
            <div className={styles.card}>
                <div className={styles.icons} aria-hidden>
                    <BrowserChrome size={28} />
                    {running && <Spinner size="sm" />}
                </div>
                <h2 id={titleId} className={styles.title}>
                    {title}
                </h2>
                {description && (
                    <Text as="p" variant="sm" color="secondary" className={styles.description}>
                        {description}
                    </Text>
                )}
                {problem && (
                    <Alert color="danger" className={styles.alert}>
                        <AlertIcon>
                            <AttentionCircle />
                        </AlertIcon>
                        <AlertDescription>{problem}</AlertDescription>
                        {(failed?.terminal || failed?.log) && (
                            <AlertAction>
                                <Button variant="bordered" size="sm" onPress={() => setShowOutput(true)}>
                                    {m.desktop_workspace_show_output()}
                                </Button>
                            </AlertAction>
                        )}
                    </Alert>
                )}
                <div className={styles.actions}>
                    <Button
                        variant="filled"
                        color={running ? 'secondary' : 'contrast'}
                        size="sm"
                        onPress={action.onPress}
                    >
                        {action.label}
                    </Button>
                </div>
            </div>
            {showOutput !== undefined && (
                // The terminal belongs to the device of this page, which may not be the one the rest of the window shows.
                <PlaceTransportProvider value={transport}>
                    <Suspense fallback={null}>
                        <OperationDialog
                            name="hosted-browser-install"
                            title={m.desktop_connections_hosted_browser_install()}
                            running={running}
                            isOpen={showOutput}
                            onOpenChange={setShowOutput}
                            maintenance={maintenance}
                        />
                    </Suspense>
                </PlaceTransportProvider>
            )}
        </section>
    );
}
