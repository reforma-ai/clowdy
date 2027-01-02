import { Button } from '@clowdy/components/Button';
import { GridList, GridListItem, Menu, MenuItem, MenuTrigger, RowControls } from '@clowdy/components/List';
import { PanelEmptyState, PanelLoadingState } from '@clowdy/components/Panel';
import { Popover } from '@clowdy/components/Popover';
import { Scrollable } from '@clowdy/components/Scrollable';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { CircleWarning, Message, Plus } from '@clowdy/icons/14';
import { MAX_SPACE_AUTOMATIONS } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';

import { formatFullTime, formatMessageTime } from '../../shared/time';
import { titleWhenCut } from '../../shared/titleWhenCut';
import { useNow } from '../../shared/useNow';
import { formatAgo } from '../tasks/taskView';
import styles from './Automations.module.css';
import { switchAutomation } from './actions';
import { useAutomations } from './context';
import { hasEvents, useServices } from './eventServices';
import { FailedState, PageNote, SectionHead, StateIcon } from './parts';
import { SectionTabs } from './SectionTabs';
import { templatesFor } from './templates';
import { isStopped, problemText, RUN_STATES, triggersText } from './text';

import type { AutomationListItem } from '@clowdy/protocol';

/** Every automation of the Space, with what starts it and how its last run went. */
export const AutomationsList = observer(function AutomationsList() {
    const { store, go, describeInChat } = useAutomations();
    const { automations, listState, listFailure, isAdmin } = store;

    return (
        <>
            <SectionHead>
                <SectionTabs page="list" />
                <div className={styles.filters}>{isAdmin && <NewAutomationButton />}</div>
            </SectionHead>
            {listFailure && automations.length > 0 && (
                <PageNote
                    title={listFailure.kind === 'away' ? m.automation_cloud_away() : m.automation_load_failed()}
                />
            )}
            {listFailure && automations.length === 0 ? (
                <FailedState failure={listFailure} onRetry={() => void store.readList()} />
            ) : listState === 'loading' ? (
                <PanelLoadingState label={m.automation_loading()} />
            ) : automations.length === 0 ? (
                <PanelEmptyState
                    title={m.automation_none()}
                    description={isAdmin ? m.automation_none_description() : m.automation_none_member_description()}
                    action={
                        isAdmin && (
                            <div className={styles.emptyActions}>
                                <Button size="sm" variant="bordered" onPress={describeInChat}>
                                    <Message />
                                    {m.automation_describe_in_chat()}
                                </Button>
                                <NewAutomationButton />
                            </div>
                        )
                    }
                />
            ) : (
                <Scrollable className={styles.scroll} contentClass={styles.column} edgeFade>
                    <div className={styles.columns} aria-hidden="true">
                        <Text variant="xs" color="secondary">
                            {m.automation_field_name()}
                        </Text>
                        <Text variant="xs" color="secondary">
                            {m.automation_starts()}
                        </Text>
                        <Text variant="xs" color="secondary">
                            {m.automation_field_device()}
                        </Text>
                        <Text variant="xs" color="secondary">
                            {m.automation_next_start()}
                        </Text>
                        <Text variant="xs" color="secondary">
                            {m.automation_last_run()}
                        </Text>
                    </div>
                    <GridList
                        size="lg"
                        aria-label={m.automations_title()}
                        className={styles.rows}
                        keyboardNavigationBehavior="tab"
                        onAction={id => go({ page: 'automation', automationId: String(id) })}
                    >
                        {automations.map(automation => (
                            <AutomationRow key={automation.id} automation={automation} />
                        ))}
                    </GridList>
                </Scrollable>
            )}
        </>
    );
});

const AutomationRow = observer(function AutomationRow({ automation }: { automation: AutomationListItem }) {
    const { store } = useAutomations();
    const now = useNow();
    const { name, place, lastRun, nextRunAt, triggers, enabled } = automation;
    const problem = problemText(automation);
    const services = useServices(store, hasEvents(triggers));
    const starts = triggersText(triggers, undefined, services);
    const next = nextRunAt === null ? '–' : formatMessageTime(nextRunAt, now);
    const device = place?.machineName ?? '–';

    return (
        <GridListItem
            id={automation.id}
            textValue={[name, problem ?? starts].join(', ')}
            className={styles.row}
            endAffix={
                <RowControls>
                    <AutomationSwitch automation={automation} />
                </RowControls>
            }
        >
            <span className={styles.automationRow} data-off={!enabled || undefined}>
                <span className={styles.words}>
                    <Text variant="sm" weight="medium" truncate onPointerEnter={titleWhenCut(name)}>
                        {name}
                    </Text>
                    {problem && (
                        <span className={styles.problem}>
                            <CircleWarning aria-hidden />
                            <Text variant="sm" color="warning" truncate onPointerEnter={titleWhenCut(problem)}>
                                {problem}
                            </Text>
                        </span>
                    )}
                    <Text
                        variant="sm"
                        color="secondary"
                        truncate
                        className={problem ? styles.narrowHidden : styles.narrowOnly}
                    >
                        {problem ? '' : starts}
                    </Text>
                </span>
                <Text
                    variant="sm"
                    color="secondary"
                    truncate
                    className={styles.cell}
                    onPointerEnter={titleWhenCut(starts)}
                >
                    {starts}
                </Text>
                <Text
                    variant="sm"
                    color="secondary"
                    truncate
                    className={styles.cell}
                    onPointerEnter={titleWhenCut(device)}
                >
                    {device}
                </Text>
                <Text
                    variant="sm"
                    color="secondary"
                    truncate
                    className={styles.cell}
                    title={nextRunAt === null ? undefined : formatFullTime(nextRunAt)}
                >
                    {next}
                </Text>
                <span className={styles.cell}>
                    {lastRun ? (
                        <span className={styles.last}>
                            <StateIcon state={lastRun.state} />
                            <Text
                                variant="sm"
                                color="secondary"
                                truncate
                                title={`${RUN_STATES[lastRun.state].label()}, ${formatFullTime(lastRun.createdAt)}`}
                            >
                                {formatAgo(lastRun.createdAt, now)}
                            </Text>
                        </span>
                    ) : (
                        <Text variant="sm" color="secondary" truncate>
                            {'–'}
                        </Text>
                    )}
                </span>
            </span>
        </GridListItem>
    );
});

/** On or off. It starts nothing by itself before an administrator has confirmed it, and only they can switch it. */
export const AutomationSwitch = observer(function AutomationSwitch({ automation }: { automation: AutomationListItem }) {
    const { store } = useAutomations();
    const isVerified = automation.version === automation.verifiedVersion;
    const reason = !store.isAdmin
        ? m.automation_only_admin_switches()
        : automation.enabled
          ? undefined
          : isVerified
            ? // The other starts go on when one of them is broken.
              isStopped(automation)
                ? problemText(automation)
                : undefined
            : m.automation_confirm_first();
    return (
        <Switch
            size="sm"
            aria-label={m.automation_switch({ name: automation.name })}
            isSelected={automation.enabled}
            isDisabled={reason !== undefined}
            disabledReason={reason}
            onChange={enabled => void switchAutomation(store, automation, enabled)}
        />
    );
});

/** The ready automations a person can start from. */
export const NewAutomationButton = observer(function NewAutomationButton() {
    const { store, go, describeInChat } = useAutomations();
    const services = useServices(store, true);
    const isFull = store.automations.length >= MAX_SPACE_AUTOMATIONS;
    return (
        <MenuTrigger>
            <Button
                size="sm"
                color="primary"
                isDisabled={isFull}
                disabledReason={isFull ? m.automation_too_many({ count: MAX_SPACE_AUTOMATIONS }) : undefined}
            >
                <Plus />
                {m.automation_new()}
            </Button>
            <Popover placement="bottom end">
                <Menu
                    width={320}
                    aria-label={m.automation_new()}
                    onAction={id => (id === 'chat' ? describeInChat() : go({ page: 'new', template: String(id) }))}
                >
                    {templatesFor(services?.connections ?? []).map(({ id, name, description }) => (
                        <MenuItem key={id} id={id} stacked text={name()} description={description()}>
                            {name()}
                        </MenuItem>
                    ))}
                    <MenuItem
                        id="chat"
                        stacked
                        text={m.automation_describe_in_chat()}
                        description={m.automation_describe_in_chat_description()}
                    >
                        {m.automation_describe_in_chat()}
                    </MenuItem>
                </Menu>
            </Popover>
        </MenuTrigger>
    );
});
