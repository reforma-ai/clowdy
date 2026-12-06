import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { INPUT_CONTROL_AFFIX, Input } from '@clowdy/components/Input';
import { Tab, TabStrip } from '@clowdy/components/TabStrip';
import { toast } from '@clowdy/components/Toast';
import { ArrowLeft, ArrowRight, ArrowUpRight, Close, CursorClick, Plus, Refresh } from '@clowdy/icons/14';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { browserAddress, canOpenExternally } from '../../../shared/browser';
import { useProjectUi, useRootStore } from '../../stores';
import { ClosePanelButton } from '../sidePanel/ClosePanelButton';
import { BrowserServersCard } from './BrowserServers';
import { ServersMenuButton } from './BrowserServersMenu';
import styles from './BrowserTab.module.css';
import { BrowserWelcome } from './BrowserWelcome';
import { watchBrowserBounds } from './browserBounds';
import { shouldOfferBrowserImport } from './browserImportOffer';

import type { BrowserCommand, BrowserState } from '../../../shared/browser';

const empty: BrowserState = { tabs: [], selectedId: null };

export default function BrowserTab() {
    const { ui } = useRootStore();
    const projectUi = useProjectUi();
    const bridge = window.desktop?.browser;
    const [state, setState] = useState<BrowserState>(empty);
    const [initialized, setInitialized] = useState(false);
    const [welcomeOpen, setWelcomeOpen] = useState(() => !!bridge && shouldOfferBrowserImport());
    const [value, setValue] = useState('');
    const [editing, setEditing] = useState(false);
    const host = useRef<HTMLDivElement>(null);
    const addressInput = useRef<HTMLInputElement>(null);
    const selectAddressOnFocus = useRef(false);
    const warnedAboutRestore = useRef(false);
    const initialTabPending = useRef(true);
    const seenTabCount = useRef(0);
    const tabCount = state.tabs.length;
    const selected = state.tabs.find(tab => tab.id === state.selectedId);
    // A blank tab the agent controls is not ours to fill or to load a server into.
    const isEmptyTab = (!selected || selected.url === 'about:blank') && !selected?.control;
    const displayAddress = value.replace(/^https?:\/\//i, '');
    const addressParts = /^https?:\/\/([^/?#]+)([/?#].*)$/i.exec(value);
    const send = (command: BrowserCommand) =>
        void bridge?.command(command).catch(() => toast.error({ message: 'Couldn’t update the browser' }));

    useEffect(() => {
        if (!bridge) return;
        let active = true;
        const off = bridge.onState(next => {
            if (active) {
                setState(next);
                if (next.tabs.length > 0) initialTabPending.current = false;
                if (next.sessionRestoreAvailable === false && !warnedAboutRestore.current) {
                    warnedAboutRestore.current = true;
                    toast.error({ message: 'Browser tabs couldn’t be saved or restored' });
                }
            }
        });
        const offFocus = bridge.onFocusAddress(() => {
            const input = addressInput.current;
            if (!input) return;
            if (document.activeElement === input) input.select();
            else {
                selectAddressOnFocus.current = true;
                input.focus();
            }
        });
        void bridge.command({ type: 'state' }).then(next => {
            if (!active) return;
            setState(next);
            if (next.tabs.length > 0) initialTabPending.current = false;
            setInitialized(true);
            if (next.sessionRestoreAvailable === false && !warnedAboutRestore.current) {
                warnedAboutRestore.current = true;
                toast.error({ message: 'Browser tabs couldn’t be saved or restored' });
            }
        });
        return () => {
            active = false;
            off();
            offFocus();
            void bridge.command({ type: 'bounds', bounds: null });
        };
    }, [bridge]);
    // Closing the last tab shuts the panel, as closing the last file does in Files. Opening the panel again starts with a new tab. A browser that had no tabs when it came on show is left alone.
    useEffect(() => {
        const previous = seenTabCount.current;

        seenTabCount.current = tabCount;
        if (previous > 0 && tabCount === 0) projectUi.closeSidePanel();
    }, [tabCount, projectUi]);
    useEffect(() => {
        if (!bridge || !initialized || welcomeOpen || ui.settingsOpen || !initialTabPending.current) return;
        initialTabPending.current = false;
        void bridge.command({ type: 'new' }).catch(() => toast.error({ message: 'Couldn’t open a browser tab' }));
    }, [bridge, initialized, welcomeOpen, ui.settingsOpen]);
    useEffect(() => {
        if (!ui.settingsOpen && welcomeOpen && !shouldOfferBrowserImport()) setWelcomeOpen(false);
    }, [ui.settingsOpen, welcomeOpen]);
    useLayoutEffect(() => {
        if (editing && selectAddressOnFocus.current) {
            selectAddressOnFocus.current = false;
            addressInput.current?.select();
        }
    }, [editing]);
    useEffect(() => {
        if (!editing) setValue(selected?.url === 'about:blank' ? '' : (selected?.url ?? ''));
    }, [selected?.url, editing]);
    useEffect(() => {
        if (!bridge || !host.current) return;
        return watchBrowserBounds(host.current, bounds => {
            void bridge.command({ type: 'bounds', bounds }).catch(console.error);
        });
    }, [bridge]);

    if (!bridge) return <div className={styles.message}>Browser is available in the desktop app</div>;
    return (
        <div className={styles.root}>
            <TabStrip
                aria-label="Browser tabs"
                end={
                    <div className={styles.close}>
                        <ClosePanelButton />
                    </div>
                }
                afterTabs={
                    <Button
                        variant="filling"
                        color="secondary"
                        size="xs"
                        iconOnly
                        aria-label="New tab"
                        onPress={() => send({ type: 'new' })}
                    >
                        <Plus />
                    </Button>
                }
            >
                {state.tabs.map(tab => (
                    <Tab
                        key={tab.id}
                        label={tab.url === 'about:blank' ? 'New tab' : tab.title || tab.url || 'New tab'}
                        tooltip={tab.url}
                        icon={tab.favicon && <img className={styles.favicon} src={tab.favicon} alt="" />}
                        active={tab.id === state.selectedId}
                        overlayClose
                        closeLabel={`Close ${tab.title || 'tab'}`}
                        onSelect={() => send({ type: 'select', id: tab.id })}
                        onClose={() => send({ type: 'close', id: tab.id })}
                    />
                ))}
            </TabStrip>
            <div className={styles.toolbar}>
                <Button
                    variant="filling"
                    color="secondary"
                    size="sm"
                    iconOnly
                    aria-label="Back"
                    isDisabled={!selected?.canGoBack}
                    onPress={() => send({ type: 'back' })}
                >
                    <ArrowLeft />
                </Button>
                <Button
                    variant="filling"
                    color="secondary"
                    size="sm"
                    iconOnly
                    aria-label="Forward"
                    isDisabled={!selected?.canGoForward}
                    onPress={() => send({ type: 'forward' })}
                >
                    <ArrowRight />
                </Button>
                <Button
                    variant="filling"
                    color="secondary"
                    size="sm"
                    iconOnly
                    aria-label={selected?.loading ? 'Stop loading' : 'Reload'}
                    isDisabled={!selected}
                    onPress={() => send({ type: selected?.loading ? 'stop' : 'reload' })}
                >
                    {selected?.loading ? <Close /> : <Refresh />}
                </Button>
                <div className={styles.addressContainer}>
                    <Input
                        type="text"
                        variant="transparent"
                        size="sm"
                        className={`${styles.address} ${!editing && addressParts && selected?.control?.phase !== 'active' ? styles.addressPreview : ''}`}
                        aria-label="Address or search"
                        inputRef={addressInput}
                        placeholder="Search or enter address"
                        value={editing ? value : displayAddress}
                        onChange={setValue}
                        onMouseDown={event => {
                            if (event.button === 0 && document.activeElement !== addressInput.current) {
                                event.preventDefault();
                                addressInput.current?.focus();
                            }
                        }}
                        onFocus={() => {
                            selectAddressOnFocus.current = true;
                            setEditing(true);
                        }}
                        onBlur={() => setEditing(false)}
                        onSubmit={() => {
                            const url = browserAddress(value);
                            if (url) {
                                send({ type: 'navigate', url });
                                addressInput.current?.blur();
                            } else if (value.trim()) toast.error({ message: 'Enter a valid address' });
                        }}
                    >
                        {selected?.control?.phase === 'active' && (
                            <Chip slot="suffix" tone="neutral" icon={<CursorClick />} className={styles.controlBadge}>
                                <span role="status" aria-live="polite">
                                    Agent controls this tab
                                </span>
                            </Chip>
                        )}
                        <Button
                            slot="suffix"
                            data-input-affix={INPUT_CONTROL_AFFIX}
                            variant="filling"
                            color="secondary"
                            size="xs"
                            iconOnly
                            aria-label="Open in external browser"
                            tooltip="Open in external browser"
                            isDisabled={!selected || !canOpenExternally(selected.url)}
                            onPress={() => {
                                if (selected)
                                    void bridge
                                        .command({ type: 'openExternal', id: selected.id })
                                        .catch(() =>
                                            toast.error({ message: 'Couldn’t open the page in the external browser' })
                                        );
                            }}
                        >
                            <ArrowUpRight aria-hidden />
                        </Button>
                    </Input>
                    {!editing && addressParts && selected?.control?.phase !== 'active' && (
                        <div className={styles.addressText} aria-hidden="true">
                            <span>{addressParts[1]}</span>
                            <span className={styles.addressRemainder}>{addressParts[2]}</span>
                        </div>
                    )}
                </div>
                <ServersMenuButton isEmptyTab={isEmptyTab} />
            </div>
            {selected?.control && selected.control.phase !== 'active' && (
                <div className={styles.toolbar}>
                    <span role="status" aria-live="polite">
                        {selected.control.phase === 'paused'
                            ? 'Paused'
                            : selected.control.phase === 'isolated'
                              ? selected.control.isolation === 'dialog'
                                  ? 'A page dialog is keeping this tab isolated'
                                  : selected.control.isolation === 'cleanup'
                                    ? 'Browser control could not finish safely'
                                    : 'This tab is isolated while browser control is ending'
                              : 'Handed off to you'}
                    </span>
                    {selected.control.phase === 'isolated' ? (
                        <>
                            {selected.control.isolation === 'dialog' && (
                                <Button
                                    size="xs"
                                    variant="filling"
                                    color="secondary"
                                    isDisabled={!selected.control.retryAvailable}
                                    onPress={() => send({ type: 'agentRetry', id: selected.id })}
                                >
                                    Retry dismissal
                                </Button>
                            )}
                            <Button
                                size="xs"
                                variant="filling"
                                color="secondary"
                                onPress={() => send({ type: 'agentClose', id: selected.id })}
                            >
                                Close tab
                            </Button>
                        </>
                    ) : (
                        <Button
                            size="xs"
                            variant="filling"
                            color="secondary"
                            onPress={() =>
                                send({
                                    type: selected.control?.phase === 'paused' ? 'agentResume' : 'agentDone',
                                })
                            }
                        >
                            {selected.control.phase === 'paused' ? 'Resume' : 'Done'}
                        </Button>
                    )}
                </div>
            )}
            <div className={styles.page} ref={host}>
                <BrowserWelcome
                    isOpen={welcomeOpen}
                    onLater={() => setWelcomeOpen(false)}
                    onImport={() => {
                        ui.openSettings('browser');
                        setWelcomeOpen(false);
                    }}
                />
                {initialized && !welcomeOpen && isEmptyTab && (
                    // A tab of its own for each empty tab, so a start that was pressed in one never loads in another.
                    <BrowserServersCard key={selected?.id} />
                )}
                {selected?.error && <div className={styles.message}>Couldn't load this page</div>}
            </div>
        </div>
    );
}
