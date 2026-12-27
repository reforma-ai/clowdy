import { Button } from '@clowdy/components/Button';
import { ControlGroup, ControlGroupInput } from '@clowdy/components/ControlGroup';
import { ListBox, ListBoxHeader, ListBoxItem, ListBoxSection } from '@clowdy/components/List';
import { Popover, PopoverScroll, PopoverTrigger } from '@clowdy/components/Popover';
import { Separator } from '@clowdy/components/Separator';
import * as m from '@clowdy/i18n/messages';
import { Height, RefreshRight, Width } from '@clowdy/icons/14';
import { Desktop, Devices, Mobile, Tablet } from '@clowdy/icons/16';
import { useLayoutEffect, useRef, useState } from 'react';

import {
    BROWSER_DEVICE_GROUPS,
    clampViewportSize,
    customViewport,
    deviceClassOf,
    deviceOf,
    deviceViewport,
    findDevice,
    formatViewportSize,
    MAX_VIEWPORT_SIZE,
    MIN_VIEWPORT_SIZE,
    rotateViewport,
} from '../../bridge/browserDevices';
import styles from './BrowserViewport.module.css';

import type { RefObject } from 'react';
import type { BrowserCommand } from '../../bridge/browser';
import type { BrowserViewport } from '../../bridge/browserDevices';

/** The panel's page area in pixels: what a tab that has no size of its own (Auto) is drawn at. Zero until the panel has reported it. */
export interface BrowserArea {
    width: number;
    height: number;
}

interface ViewportProps {
    /** The size the tab's page is drawn at. Absent means Auto: the page fills the area. */
    viewport: BrowserViewport | undefined;
    area: BrowserArea;
    send: (command: Extract<BrowserCommand, { type: 'viewport' }>) => void;
}

const AUTO = 'auto';
const ICONS = { phone: Mobile, tablet: Tablet, desktop: Desktop } as const;
const INTEGER = { maximumFractionDigits: 0, useGrouping: false } as const;

/** The content of the size popover. Mounted only while it is open, so its fields start from the size the page has when it opens. */
export function ViewportPickerContent({
    viewport,
    area,
    send,
    close,
    applyRef,
}: ViewportProps & {
    close: () => void;
    applyRef?: RefObject<(() => void) | null>;
}) {
    const applied = viewport ?? area;
    const [size, setSize] = useState({ width: applied.width, height: applied.height });
    // What Enter applies: the fields as they are now, which an event handler that was made before the last edit would not see.
    const latest = useRef(size);
    const [seen, setSeen] = useState(formatViewportSize(applied.width, applied.height));
    const edit = (next: { width: number; height: number }) => {
        latest.current = next;
        setSize(next);
    };

    // The tab's size changed while the popover is open (the rotate button, the agent): the fields show the size the page has.
    const now = formatViewportSize(applied.width, applied.height);
    if (now !== seen) {
        setSeen(now);
        latest.current = { width: applied.width, height: applied.height };
        setSize(latest.current);
    }

    const applySize = () => {
        const width = clampViewportSize(latest.current.width);
        const height = clampViewportSize(latest.current.height);
        // A size the page already has is not a change: Auto stays Auto.
        if (width !== applied.width || height !== applied.height)
            send({ type: 'viewport', viewport: customViewport(viewport, width, height) });
    };
    useLayoutEffect(() => {
        if (!applyRef) return;
        applyRef.current = applySize;
        return () => {
            applyRef.current = null;
        };
    });
    const apply = () => {
        applySize();
        close();
    };
    const rotate = () => {
        const { width, height } = latest.current;
        // A page that is at the size the fields show is turned as the device it is, with its touch and its ratio. Fields that were edited only trade places.
        if (viewport && width === viewport.width && height === viewport.height)
            send({ type: 'viewport', viewport: rotateViewport(viewport) });
        else edit({ width: height, height: width });
    };
    const field = (side: 'width' | 'height') => (value: number) => {
        // An empty field has no size: it goes back to the one it had when it is left.
        if (Number.isFinite(value)) edit({ ...latest.current, [side]: value });
    };
    const selected = viewport ? deviceOf(viewport)?.id : AUTO;

    return (
        <div className={styles.content}>
            <div className={styles.size}>
                <ControlGroup className={styles.fields} columns={2}>
                    <ControlGroupInput
                        type="number"
                        aria-label={m.desktop_connections_width()}
                        suffix="px"
                        minValue={MIN_VIEWPORT_SIZE}
                        maxValue={MAX_VIEWPORT_SIZE}
                        formatOptions={INTEGER}
                        value={size.width}
                        onChange={field('width')}
                        onSubmit={apply}
                        autoFocus
                        autoSelect
                    >
                        <Width slot="prefix" aria-hidden />
                    </ControlGroupInput>
                    <ControlGroupInput
                        type="number"
                        aria-label={m.desktop_connections_height()}
                        suffix="px"
                        minValue={MIN_VIEWPORT_SIZE}
                        maxValue={MAX_VIEWPORT_SIZE}
                        formatOptions={INTEGER}
                        value={size.height}
                        onChange={field('height')}
                        onSubmit={apply}
                    >
                        <Height slot="prefix" aria-hidden />
                    </ControlGroupInput>
                </ControlGroup>
                <Button
                    variant="filling"
                    color="secondary"
                    size="sm"
                    iconOnly
                    aria-label={m.desktop_connections_rotate()}
                    tooltip={m.desktop_connections_rotate()}
                    onPress={rotate}
                >
                    <RefreshRight />
                </Button>
            </div>
            <Separator spacing="xs" />
            <PopoverScroll maxHeight="70vh">
                <ListBox
                    aria-label={m.desktop_connections_device_size()}
                    size="sm"
                    autoFocus={false}
                    selectionMode="single"
                    disallowEmptySelection
                    selectedKeys={selected ? [selected] : []}
                    onSelectionChange={keys => {
                        if (keys === 'all') return;
                        const id = String([...keys][0] ?? '');
                        const device = findDevice(id);
                        if (id === AUTO) send({ type: 'viewport', viewport: null });
                        else if (device) send({ type: 'viewport', viewport: deviceViewport(device) });
                        else return;
                        close();
                    }}
                >
                    <ListBoxSection>
                        <ListBoxItem
                            id={AUTO}
                            text={m.desktop_connections_auto()}
                            description={area.width > 0 ? formatViewportSize(area.width, area.height) : undefined}
                        />
                    </ListBoxSection>
                    {BROWSER_DEVICE_GROUPS.map(group => (
                        <ListBoxSection key={group.id}>
                            <ListBoxHeader>{group.title}</ListBoxHeader>
                            {group.devices.map(device => (
                                <ListBoxItem
                                    key={device.id}
                                    id={device.id}
                                    text={device.name}
                                    description={formatViewportSize(device.width, device.height)}
                                />
                            ))}
                        </ListBoxSection>
                    ))}
                </ListBox>
            </PopoverScroll>
        </div>
    );
}

/**
 * The button before the `…` opens the size picker and indicates whether the page has a size of its own.
 */
export function ViewportButton({ hasPage, ...viewport }: ViewportProps & { hasPage: boolean }) {
    const [isOpen, setIsOpen] = useState(false);
    const applyRef = useRef<(() => void) | null>(null);
    const popoverRef = useRef<HTMLDivElement>(null);
    const width = viewport.viewport?.width ?? viewport.area.width;
    const Icon = viewport.viewport ? ICONS[deviceClassOf(width)] : Devices;

    return (
        <PopoverTrigger
            isOpen={isOpen}
            onOpenChange={open => {
                if (!open) {
                    const focused = document.activeElement;
                    if (focused instanceof HTMLElement && popoverRef.current?.contains(focused)) focused.blur();
                    applyRef.current?.();
                }
                setIsOpen(open);
            }}
        >
            <Button
                variant="filling"
                color="secondary"
                size="sm"
                iconOnly
                className={viewport.viewport ? styles.active : undefined}
                aria-label={
                    width > 0
                        ? m.desktop_connections_device_size_v0_pixels_wide({ v0: width })
                        : m.desktop_connections_device_size()
                }
                tooltip={m.desktop_connections_device_size()}
                tooltipDisabled={isOpen}
                isDisabled={!hasPage}
            >
                <Icon aria-hidden />
            </Button>
            <Popover ref={popoverRef} placement="bottom end" spacing="xs" width={300}>
                <ViewportPickerContent {...viewport} close={() => setIsOpen(false)} applyRef={applyRef} />
            </Popover>
        </PopoverTrigger>
    );
}
