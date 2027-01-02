import { Button } from '@clowdy/components/Button';
import { Popover, PopoverScroll } from '@clowdy/components/Popover';
import * as m from '@clowdy/i18n/messages';
import { AttentionCircle } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { waitingRunsOf } from '../../features/automations/runNotifications';
import { RailItem } from '../../shared/RailItem';
import { useRootStore } from '../../stores';
import { ActivityMenuBody } from '../ActivityStatus';
import activityStyles from '../ActivityStatus.module.css';
import styles from './MobileShell.module.css';

import type { RootStore } from '../../stores';

/** Chats and runs that wait for the person, in all Spaces. */
export const waitingTotal = (root: RootStore): number =>
    (root.activity.status === 'ready' ? root.activity.attentionTotal : 0) + (waitingRunsOf(root)?.count ?? 0);

/**
 * How many things wait for the person, and the list of them. Every view of the phone has it while there is something: the bar over a page, the top of the list of chats and
 * the bar of the tools.
 */
export const WaitingButton = observer(function WaitingButton({
    kind,
    showLabel,
}: {
    kind: 'bar' | 'list' | 'tools';
    showLabel?: boolean;
}) {
    const root = useRootStore();
    const count = waitingTotal(root);
    const [isOpen, setOpen] = useState(false);
    const place = useRef<HTMLSpanElement>(null);
    useEffect(() => {
        if (count === 0) setOpen(false);
    }, [count]);
    if (count === 0) return null;
    const label = m.desktop_settings_activity_waiting_count({ count });
    const short = count > 99 ? '99+' : String(count);
    const open = () => setOpen(true);

    return (
        <span ref={place} className={styles.waiting} data-kind={kind} data-waiting="">
            {kind === 'tools' ? (
                <RailItem
                    label={short}
                    ariaLabel={label}
                    icon={AttentionCircle}
                    size={14}
                    showLabel={showLabel}
                    current={isOpen}
                    onPress={open}
                />
            ) : (
                <Button
                    variant="filling"
                    color="primary"
                    size={kind === 'list' ? 'md' : 'sm'}
                    aria-label={label}
                    aria-haspopup="menu"
                    aria-expanded={isOpen}
                    onPress={open}
                >
                    <AttentionCircle aria-hidden />
                    {kind === 'list' ? label : short}
                </Button>
            )}
            <Popover
                triggerRef={place}
                isOpen={isOpen}
                onOpenChange={setOpen}
                aria-label={m.desktop_settings_activity_need_attention()}
                className={activityStyles.popover}
            >
                <PopoverScroll maxHeight="min(70vh, 34rem)">
                    <ActivityMenuBody onlyWaiting onSelect={() => setOpen(false)} />
                </PopoverScroll>
            </Popover>
        </span>
    );
});
