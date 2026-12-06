import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { ListBox, ListBoxHeader, ListBoxItem, ListBoxSection } from '@clowdy/components/List';
import { Popover, PopoverScroll, PopoverTrigger } from '@clowdy/components/Popover';
import { Separator } from '@clowdy/components/Separator';
import { Desktop, Mobile, RefreshRight, Tablet } from '@clowdy/icons/14';
import { useRef, useState } from 'react';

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
} from '../../../shared/browserDevices';
import styles from './BrowserViewport.module.css';

import type { BrowserCommand } from '../../../shared/browser';
import type { BrowserViewport } from '../../../shared/browserDevices';

/** The panel's page area in pixels: what a tab that has no size of its own (Responsive) is drawn at. Zero until the panel has reported it. */
export interface BrowserArea {
    width: number;
    height: number;
}

interface ViewportProps {
    /** The size the tab's page is drawn at. Absent means Responsive: the page fills the area. */
    viewport: BrowserViewport | undefined;
    area: BrowserArea;
    send: (command: BrowserCommand) => void;
}

const RESPONSIVE = 'responsive';
const ICONS = { phone: Mobile, tablet: Tablet, desktop: Desktop } as const;
const INTEGER = { maximumFractionDigits: 0, useGrouping: false } as const;

/** The content of the size popover. Mounted only while it is open, so its fields start from the size the page has when it opens. */
export function ViewportPickerContent({ viewport, area, send, close }: ViewportProps & { close: () => void }) {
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

    const apply = () => {
        const width = clampViewportSize(latest.current.width);
        const height = clampViewportSize(latest.current.height);
        // A size the page already has is not a change: Responsive stays Responsive.
        if (width !== applied.width || height !== applied.height)
            send({ type: 'viewport', viewport: customViewport(viewport, width, height) });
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
    const selected = viewport ? deviceOf(viewport)?.id : RESPONSIVE;

    return (
        <div className={styles.content}>
            <div className={styles.size}>
                <Input
                    type="number"
                    size="sm"
                    variant="bordered"
                    aria-label="Width"
                    suffix="px"
                    className={styles.field}
                    minValue={MIN_VIEWPORT_SIZE}
                    maxValue={MAX_VIEWPORT_SIZE}
                    formatOptions={INTEGER}
                    value={size.width}
                    onChange={field('width')}
                    onSubmit={apply}
                    autoFocus
                    autoSelect
                />
                <span className={styles.times} aria-hidden="true">
                    ×
                </span>
                <Input
                    type="number"
                    size="sm"
                    variant="bordered"
                    aria-label="Height"
                    suffix="px"
                    className={styles.field}
                    minValue={MIN_VIEWPORT_SIZE}
                    maxValue={MAX_VIEWPORT_SIZE}
                    formatOptions={INTEGER}
                    value={size.height}
                    onChange={field('height')}
                    onSubmit={apply}
                />
                <Button
                    variant="filling"
                    color="secondary"
                    size="sm"
                    iconOnly
                    aria-label="Rotate"
                    tooltip="Rotate"
                    onPress={rotate}
                >
                    <RefreshRight />
                </Button>
            </div>
            <Separator spacing="xs" />
            <PopoverScroll maxHeight="70vh">
                <ListBox
                    aria-label="Device size"
                    size="sm"
                    autoFocus={false}
                    selectionMode="single"
                    disallowEmptySelection
                    selectedKeys={selected ? [selected] : []}
                    onSelectionChange={keys => {
                        if (keys === 'all') return;
                        const id = String([...keys][0] ?? '');
                        const device = findDevice(id);
                        if (id === RESPONSIVE) send({ type: 'viewport', viewport: null });
                        else if (device) send({ type: 'viewport', viewport: deviceViewport(device) });
                        else return;
                        close();
                    }}
                >
                    <ListBoxSection>
                        <ListBoxItem
                            id={RESPONSIVE}
                            text="Responsive"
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
 * The button before the `…` at the end of the toolbar: an icon for the kind of screen the page is drawn at, and its width. It opens the picker of the size. With no size of its
 * own the page fills the panel, and the button shows the panel's width as it changes.
 */
export function ViewportButton({ hasPage, ...viewport }: ViewportProps & { hasPage: boolean }) {
    const [isOpen, setIsOpen] = useState(false);
    const width = viewport.viewport?.width ?? viewport.area.width;
    const Icon = ICONS[deviceClassOf(width)];

    return (
        <PopoverTrigger isOpen={isOpen} onOpenChange={setIsOpen}>
            <Button
                variant="filling"
                color="secondary"
                size="sm"
                aria-label={width > 0 ? `Device size, ${width} pixels wide` : 'Device size'}
                tooltip="Device size"
                tooltipDisabled={isOpen}
                isDisabled={!hasPage}
            >
                <Icon aria-hidden />
                {width > 0 && <span className={styles.width}>{width}</span>}
            </Button>
            <Popover placement="bottom end" spacing="xs" width={300}>
                <ViewportPickerContent {...viewport} close={() => setIsOpen(false)} />
            </Popover>
        </PopoverTrigger>
    );
}
