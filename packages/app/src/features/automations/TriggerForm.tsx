import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { Menu, MenuHeader, MenuItem, MenuSection, MenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import { ToggleButtonGroup, ToggleButtonGroupItem } from '@clowdy/components/ToggleButtonGroup';
import { getLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { Plus, Trash } from '@clowdy/icons/14';
import {
    AUTOMATION_DAYS,
    type AutomationDay,
    type AutomationScheduleTrigger,
    type AutomationTrigger,
    MAX_AUTOMATION_TRIGGERS,
} from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';

import styles from './Automations.module.css';
import { useAutomations } from './context';
import { EventFields } from './EventFields';
import { useServices } from './eventServices';
import { ChoiceField, Field, NumberField } from './fields';
import { TaskConditions } from './TaskConditions';
import { nameOfChoice, useTaskChoices } from './taskChoices';
import { dayName, issueText, offsetName, offsetOf, ownTimezone, triggerText } from './text';

import type { AutomationDraft } from './draft';
import type { SpaceChoices } from './useSpaceChoices';

type ScheduleMode = 'days' | 'minutes' | 'hours' | 'once';

const modeOf = (trigger: AutomationScheduleTrigger): ScheduleMode =>
    'every' in trigger ? ('hours' in trigger.every ? 'hours' : 'minutes') : 'once' in trigger ? 'once' : 'days';

const MODES: readonly { id: ScheduleMode; label: () => string }[] = [
    { id: 'days', label: m.automation_schedule_days },
    { id: 'hours', label: m.automation_schedule_hours },
    { id: 'minutes', label: m.automation_schedule_minutes },
    { id: 'once', label: m.automation_schedule_once },
];

const pad = (value: number) => String(value).padStart(2, '0');

/** Tomorrow at this hour, as a field for a date and a time has it. */
function tomorrow(): string {
    const at = new Date(Date.now() + 24 * 60 * 60_000);
    return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:00`;
}

export function scheduleOf(mode: ScheduleMode, timezone = ownTimezone()): AutomationScheduleTrigger {
    switch (mode) {
        case 'days':
            return { type: 'schedule', days: ['mon', 'tue', 'wed', 'thu', 'fri'], at: '09:00', timezone };
        case 'hours':
            return { type: 'schedule', every: { hours: 2 } };
        case 'minutes':
            return { type: 'schedule', every: { minutes: 30 } };
        case 'once':
            return { type: 'schedule', once: tomorrow(), timezone };
    }
}

/** What can be added as a start. Starts of other kinds go in this list, each with its own form below. */
const KINDS: readonly { id: AutomationTrigger['type']; label: () => string; make: () => AutomationTrigger }[] = [
    { id: 'schedule', label: m.automation_trigger_schedule, make: () => scheduleOf('days') },
    { id: 'task', label: m.automation_trigger_task, make: () => ({ type: 'task', when: {} }) },
    { id: 'manual', label: m.automation_trigger_manual, make: () => ({ type: 'manual' }) },
];

/** Everything that starts the automation. */
export const TriggerForm = observer(function TriggerForm({
    draft,
    folders,
    isReadOnly,
    warning,
}: {
    draft: AutomationDraft;
    folders: SpaceChoices['folders'];
    isReadOnly: boolean;
    warning?: string;
}) {
    const { document } = draft;
    const { triggers } = document;
    const set = (next: AutomationTrigger[]) => draft.change({ ...document, triggers: next });
    const kinds = KINDS.filter(({ id }) => id !== 'manual' || !triggers.some(({ type }) => type === 'manual'));
    const problem = draft.problemAt('triggers');
    const { store } = useAutomations();
    const choices = useTaskChoices(
        store,
        triggers.some(({ type }) => type === 'task')
    );
    const services = useServices(store, true);
    // One for each event of each connected service. Which of two connections it is about is asked below.
    const events = (services?.services ?? []).flatMap(({ id, name, triggers: offered }) => {
        const connection = services!.connections.find(({ service }) => service === id);
        return connection ? [{ name, connection: connection.name, offered }] : [];
    });
    const isNothingConnected = services && services.services.length > 0 && events.length === 0;
    const nameOf = (trigger: AutomationTrigger) => triggerText(trigger, false, nameOfChoice(choices?.value), services);

    return (
        <div className={styles.form}>
            <Text variant="sm" color="secondary">
                {m.automation_triggers_hint()}
            </Text>
            {warning && (
                <Text variant="sm" color="warning">
                    {warning}
                </Text>
            )}
            {triggers.map((trigger, index) => (
                // A start has no ID of its own, and its place is its name in the document too.
                <div key={index} className={styles.trigger}>
                    <div className={styles.triggerHead}>
                        <Text variant="sm" weight="medium" className={styles.headTitle}>
                            {nameOf(trigger)}
                        </Text>
                        {!isReadOnly && triggers.length > 1 && (
                            <Button
                                size="xs"
                                variant="filling"
                                color="secondary"
                                iconOnly
                                aria-label={m.automation_trigger_remove({ name: nameOf(trigger) })}
                                onPress={() => set(triggers.toSpliced(index, 1))}
                            >
                                <Trash />
                            </Button>
                        )}
                    </div>
                    {trigger.type === 'task' && (
                        <TaskConditions
                            draft={draft}
                            path={`triggers[${index}]`}
                            trigger={trigger}
                            isReadOnly={isReadOnly}
                            onChange={next => set(triggers.with(index, next))}
                        />
                    )}
                    {trigger.type === 'event' && (
                        <EventFields
                            draft={draft}
                            path={`triggers[${index}]`}
                            trigger={trigger}
                            folders={folders}
                            isReadOnly={isReadOnly}
                            onChange={next => set(triggers.with(index, next))}
                        />
                    )}
                    {trigger.type === 'schedule' && (
                        <ScheduleFields
                            draft={draft}
                            path={`triggers[${index}]`}
                            trigger={trigger}
                            isReadOnly={isReadOnly}
                            onChange={next => set(triggers.with(index, next))}
                        />
                    )}
                </div>
            ))}
            {problem && (
                <Text role="alert" variant="sm" color="danger">
                    {issueText(problem)}
                </Text>
            )}
            {!isReadOnly && triggers.length < MAX_AUTOMATION_TRIGGERS && (
                <div className={styles.addStart}>
                    <MenuTrigger>
                        <Button size="sm" variant="filled" color="secondary">
                            <Plus />
                            {m.automation_trigger_add()}
                        </Button>
                        <Popover placement="bottom start">
                            <Menu
                                aria-label={m.automation_trigger_add()}
                                onAction={key => {
                                    const kind = KINDS.find(({ id }) => id === key);
                                    if (kind) return set([...triggers, kind.make()]);
                                    const [connection, on] = JSON.parse(String(key)) as [string, string];
                                    set([...triggers, { type: 'event', connection, on }]);
                                }}
                            >
                                {kinds.map(({ id, label }) => (
                                    <MenuItem key={id} id={id}>
                                        {label()}
                                    </MenuItem>
                                ))}
                                {events.map(({ name, connection, offered }) => (
                                    <MenuSection key={name}>
                                        <MenuHeader>{name}</MenuHeader>
                                        {offered.map(({ id, label }) => (
                                            <MenuItem key={id} id={JSON.stringify([connection, id])}>
                                                {label[getLocale()]}
                                            </MenuItem>
                                        ))}
                                    </MenuSection>
                                ))}
                            </Menu>
                        </Popover>
                    </MenuTrigger>
                    {isNothingConnected && (
                        <Text variant="sm" color="secondary">
                            {m.automation_event_nothing_connected({ service: services.services[0]!.name })}
                        </Text>
                    )}
                </div>
            )}
        </div>
    );
});

const ScheduleFields = observer(function ScheduleFields({
    draft,
    path,
    trigger,
    isReadOnly,
    onChange,
}: {
    draft: AutomationDraft;
    path: string;
    trigger: AutomationScheduleTrigger;
    isReadOnly: boolean;
    onChange: (trigger: AutomationScheduleTrigger) => void;
}) {
    const mode = modeOf(trigger);
    const timezone = 'timezone' in trigger ? trigger.timezone : undefined;
    const offset = 'once' in trigger ? offsetOf(trigger.once) : undefined;
    return (
        <div className={styles.fields}>
            <ChoiceField
                draft={draft}
                path={path}
                label={m.automation_schedule_repeat()}
                choices={MODES.map(({ id, label }) => ({ id, label: label() }))}
                value={mode}
                isDisabled={isReadOnly}
                onChange={next => onChange(scheduleOf(next as ScheduleMode, timezone))}
            />
            {'every' in trigger && (
                <NumberField
                    draft={draft}
                    path={`${path}.every.${mode}`}
                    label={
                        mode === 'hours' ? m.automation_schedule_hours_count() : m.automation_schedule_minutes_count()
                    }
                    value={'hours' in trigger.every ? trigger.every.hours : trigger.every.minutes}
                    max={mode === 'hours' ? 168 : 1440}
                    isDisabled={isReadOnly}
                    onChange={value =>
                        value !== undefined &&
                        onChange({ type: 'schedule', every: mode === 'hours' ? { hours: value } : { minutes: value } })
                    }
                />
            )}
            {'days' in trigger && (
                <>
                    <Field draft={draft} path={`${path}.days`} label={m.automation_schedule_weekdays()}>
                        <ToggleButtonGroup
                            variant="multiselect"
                            size="sm"
                            fullWidth
                            aria-label={m.automation_schedule_weekdays()}
                            className={styles.days}
                            isDisabled={isReadOnly}
                            selectedKeys={trigger.days}
                            onSelectionChange={keys =>
                                onChange({ ...trigger, days: AUTOMATION_DAYS.filter(day => keys.has(day)) })
                            }
                        >
                            {AUTOMATION_DAYS.map((day: AutomationDay) => (
                                <ToggleButtonGroupItem key={day} value={day} aria-label={dayName(day, 'long')}>
                                    {dayName(day)}
                                </ToggleButtonGroupItem>
                            ))}
                        </ToggleButtonGroup>
                    </Field>
                    <TimeField
                        draft={draft}
                        path={`${path}.at`}
                        type="time"
                        value={trigger.at}
                        isReadOnly={isReadOnly}
                        onChange={at => onChange({ ...trigger, at })}
                    />
                </>
            )}
            {'once' in trigger && (
                <TimeField
                    draft={draft}
                    path={`${path}.once`}
                    type="datetime-local"
                    value={trigger.once.slice(0, 16)}
                    isReadOnly={isReadOnly}
                    onChange={once =>
                        onChange(
                            offset === undefined
                                ? { ...trigger, once, timezone: timezone ?? ownTimezone() }
                                : { ...trigger, once: `${once}:00${offset}` }
                        )
                    }
                />
            )}
            {!('every' in trigger) && (
                <ChoiceField
                    draft={draft}
                    path={`${path}.timezone`}
                    label={m.automation_schedule_timezone()}
                    choices={[
                        ...(offset === undefined ? [] : [{ id: offset, label: offsetName(offset) }]),
                        ...Intl.supportedValuesOf('timeZone').map(id => ({ id, label: id.replace(/_/g, ' ') })),
                    ]}
                    value={offset ?? timezone ?? ownTimezone()}
                    showSearch
                    isDisabled={isReadOnly}
                    onChange={next =>
                        onChange({
                            ...trigger,
                            ...('once' in trigger && { once: trigger.once.slice(0, 16) }),
                            timezone: next,
                        })
                    }
                />
            )}
        </div>
    );
});

/** The field of the system for a time, or for a date with a time. */
function TimeField({
    draft,
    path,
    type,
    value,
    isReadOnly,
    onChange,
}: {
    draft: AutomationDraft;
    path: string;
    type: 'time' | 'datetime-local';
    value: string;
    isReadOnly: boolean;
    onChange: (value: string) => void;
}) {
    const label = type === 'time' ? m.automation_schedule_time() : m.automation_schedule_date();
    return (
        <Field draft={draft} path={path} label={label}>
            <Input
                type={type as 'text'}
                aria-label={label}
                value={value}
                isDisabled={isReadOnly}
                onChange={(next: string) => onChange(next)}
            />
        </Field>
    );
}
