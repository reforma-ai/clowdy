import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { Popover, PopoverTrigger } from '@clowdy/components/Popover';
import { TagGroup } from '@clowdy/components/Tag';
import { Text } from '@clowdy/components/Text';
import { getLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { Plus } from '@clowdy/icons/14';
import { integrationValueId } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { PickerList } from '../../shared/PickerPopover';
import { CopyField } from '../remote/CopyField';
import styles from './Automations.module.css';
import { useAutomations } from './context';
import { connectionOf, describedBy } from './eventServices';
import { ChoiceField, Field } from './fields';
import { patched } from './flowEdit';
import { issueText } from './text';

import type {
    AutomationEventTrigger,
    AutomationTrigger,
    AutomationWhoCanStart,
    IntegrationConnection,
    IntegrationFound,
    IntegrationValue,
} from '@clowdy/protocol';
import type { AutomationDraft } from './draft';
import type { SpaceChoices } from './useSpaceChoices';

/** A person stops typing for this long before the service is asked. */
const FIND_DELAY_MS = 300;

/** What is asked about an event of a connected service. Everything it says about the service comes with its description. */
export const EventFields = observer(function EventFields({
    draft,
    path,
    trigger,
    folders,
    isReadOnly,
    onChange,
}: {
    draft: AutomationDraft;
    path: string;
    trigger: AutomationEventTrigger;
    folders: SpaceChoices['folders'];
    isReadOnly: boolean;
    onChange: (trigger: AutomationEventTrigger) => void;
}) {
    const { store } = useAutomations();
    const list = store.services;
    const connection = connectionOf(list, trigger.connection);
    const described = describedBy(list, trigger);
    // Of the same service, or of any that has such an event when the one it names is gone.
    const fitting = (list?.connections ?? []).filter(({ service }) =>
        connection
            ? service === connection.service
            : list!.services.some(({ id, triggers }) => id === service && triggers.some(({ id }) => id === trigger.on))
    );
    const isConnectionAsked = list !== undefined && (!connection || fitting.length > 1);
    const folder = draft.document.where?.folder ?? folders?.[0]?.name;
    const foreign = described?.repository ? draft.problemAt('where.folder') : undefined;
    // Strangers get in through a tag in their pull request, or where anyone can start.
    const isWritten = (each: AutomationTrigger) => each.type === 'event' && Boolean(describedBy(list, each)?.write);
    const isForkLikely =
        isWritten(trigger) || (trigger.who_can_start === 'anyone' && !draft.document.triggers.some(isWritten));
    const facts = [
        described?.write ? undefined : described?.hint?.[getLocale()],
        described?.repository && folder && !foreign && m.automation_event_repository({ folder }),
        described?.repository && isForkLikely && m.automation_event_fork(),
    ]
        .filter(Boolean)
        .join(' ');
    const setWhen = (id: string, values: IntegrationValue[]) => {
        const when = patched(trigger.when ?? {}, { [id]: values.length > 0 ? values : undefined });
        onChange(patched(trigger, { when: Object.keys(when).length > 0 ? when : undefined }));
    };

    return (
        <div className={styles.fields}>
            {described && (described.hint || described.write || described.repository) && (
                <div className={styles.eventFacts}>
                    {described.write && described.hint && (
                        <Text variant="sm" color="secondary">
                            {described.hint[getLocale()]}
                        </Text>
                    )}
                    {described.write && <CopyField value={described.write} label={described.write} />}
                    {foreign?.code === 'foreign_repository' && (
                        <Text role="alert" variant="sm" color="danger">
                            {issueText(foreign)}
                        </Text>
                    )}
                    {facts && (
                        <Text variant="sm" color="secondary">
                            {facts}
                        </Text>
                    )}
                </div>
            )}
            {isConnectionAsked && (
                <ChoiceField
                    draft={draft}
                    path={`${path}.connection`}
                    label={m.automation_field_connection()}
                    choices={fitting.map(({ name }) => ({ id: name, label: name }))}
                    value={connection?.name ?? trigger.connection}
                    isDisabled={isReadOnly}
                    onChange={next => onChange({ ...trigger, connection: next })}
                />
            )}
            {described?.conditions
                .filter(({ values }) => values === 'text')
                .map(({ id, label }) => (
                    <WordsField
                        key={id}
                        draft={draft}
                        path={`${path}.when.${id}`}
                        label={label[getLocale()]}
                        values={trigger.when?.[id] ?? []}
                        isReadOnly={isReadOnly}
                        onChange={values => setWhen(id, values)}
                    />
                ))}
            <WhoFields
                draft={draft}
                path={`${path}.who_can_start`}
                who={trigger.who_can_start ?? 'team'}
                connection={connection}
                isReadOnly={isReadOnly}
                onChange={who => onChange(patched(trigger, { who_can_start: who === 'team' ? undefined : who }))}
            />
        </div>
    );
});

const wordsOf = (text: string): string[] => [
    ...new Set(
        text
            .split(',')
            .map(word => word.trim())
            .filter(Boolean)
    ),
];

/** Words with commas between them. What is typed stays as it is typed, and the document has the words. */
function WordsField({
    draft,
    path,
    label,
    values,
    isReadOnly,
    onChange,
}: {
    draft: AutomationDraft;
    path: string;
    label: string;
    values: readonly IntegrationValue[];
    isReadOnly: boolean;
    onChange: (values: string[]) => void;
}) {
    const words = values.map(integrationValueId).join(', ');
    const [text, setText] = useState(words);
    // The document changed by another way, such as a newer version of somebody else.
    if (wordsOf(text).join(', ') !== words) setText(words);
    const [problem] = draft.problemsUnder(path);
    return (
        <Field
            draft={draft}
            path={path}
            label={label}
            hint={m.automation_event_values_hint()}
            error={problem && issueText(problem)}
        >
            <Input
                type="text"
                aria-label={label}
                placeholder={m.automation_condition_any()}
                value={text}
                isDisabled={isReadOnly}
                onChange={(next: string) => {
                    setText(next);
                    onChange(wordsOf(next));
                }}
            />
        </Field>
    );
}

type WhoKind = 'team' | 'people' | 'anyone';

const WhoFields = observer(function WhoFields({
    draft,
    path,
    who,
    connection,
    isReadOnly,
    onChange,
}: {
    draft: AutomationDraft;
    path: string;
    who: AutomationWhoCanStart;
    connection: IntegrationConnection | undefined;
    isReadOnly: boolean;
    onChange: (who: AutomationWhoCanStart) => void;
}) {
    const kind: WhoKind = typeof who === 'string' ? who : 'people';
    return (
        <>
            <div className={styles.eventFacts}>
                <ChoiceField
                    draft={draft}
                    path={path}
                    label={m.automation_field_who_can_start()}
                    hint={kind === 'team' ? m.automation_who_team_hint() : undefined}
                    choices={[
                        { id: 'team', label: m.automation_who_team() },
                        { id: 'people', label: m.automation_who_people() },
                        { id: 'anyone', label: m.automation_who_anyone() },
                    ]}
                    value={kind}
                    isDisabled={isReadOnly}
                    onChange={next => onChange(next === 'people' ? { people: [] } : (next as 'team' | 'anyone'))}
                />
                {kind === 'anyone' && (
                    <>
                        <Text variant="sm" color="warning">
                            {m.automation_who_anyone_warning()}
                        </Text>
                        <Text variant="sm" color="secondary">
                            {m.automation_who_anyone_holds()}
                        </Text>
                    </>
                )}
            </div>
            {typeof who !== 'string' && (
                <PeopleField
                    draft={draft}
                    path={`${path}.people`}
                    people={who.people}
                    connection={connection}
                    isReadOnly={isReadOnly}
                    onChange={people => onChange({ people })}
                />
            )}
        </>
    );
});

/** People of the service. They are kept by their ID, so the service is asked for everyone who is added. */
const PeopleField = observer(function PeopleField({
    draft,
    path,
    people,
    connection,
    isReadOnly,
    onChange,
}: {
    draft: AutomationDraft;
    path: string;
    people: readonly IntegrationFound[];
    connection: IntegrationConnection | undefined;
    isReadOnly: boolean;
    onChange: (people: IntegrationFound[]) => void;
}) {
    const { store } = useAutomations();
    const add = useRef<HTMLButtonElement>(null);
    const [query, setQuery] = useState('');
    const [answer, setAnswer] = useState<{ text: string; found: IntegrationFound[]; hasFailed?: true }>();
    const text = query.trim();
    const connectionId = connection?.id;
    useEffect(() => {
        if (!text || !connectionId) return;
        let isOpen = true;
        const keep = (found: IntegrationFound[], hasFailed?: true) =>
            isOpen && setAnswer({ text, found, ...(hasFailed && { hasFailed }) });
        const timer = setTimeout(
            () =>
                void store.findPeople(connectionId, text).then(
                    found => keep(found),
                    () => keep([], true)
                ),
            FIND_DELAY_MS
        );
        return () => {
            isOpen = false;
            clearTimeout(timer);
        };
    }, [store, connectionId, text]);

    const service = store.services?.services.find(({ id }) => id === connection?.service)?.name ?? '';
    const current = text && answer?.text === text ? answer : undefined;
    const remove = (id: string) => {
        onChange(people.filter(person => person.id !== id));
        // The list goes with the last of them, and the focus with it.
        if (people.length === 1) add.current?.focus();
    };
    const toggle = (id: string) => {
        if (people.some(person => person.id === id)) return remove(id);
        const person = current?.found.find(found => found.id === id);
        if (person) onChange([...people, { id: person.id, name: person.name }]);
    };
    const [problem] = draft.problemsUnder(path);

    return (
        <Field draft={draft} path={path} label={m.automation_who_people_label()} error={problem && issueText(problem)}>
            <div className={styles.conditions}>
                {people.length > 0 && (
                    <TagGroup
                        aria-label={m.automation_who_people_label()}
                        className={styles.conditionValues}
                        items={people.map(({ id, name }) => ({ id, label: name, textValue: name }))}
                        onRemove={isReadOnly ? undefined : keys => remove(String([...keys][0]))}
                    />
                )}
                {!isReadOnly && connection && (
                    <PopoverTrigger>
                        <Button
                            ref={add}
                            size="sm"
                            variant="bordered"
                            iconOnly
                            aria-label={m.automation_condition_add({ name: m.automation_who_people_label() })}
                        >
                            <Plus />
                        </Button>
                        <Popover placement="bottom start" className={styles.conditionPicker} data-picker-popover="">
                            <PickerList
                                options={(current?.found ?? []).map(({ id, name }) => ({ id, label: name }))}
                                selectedIds={people.map(({ id }) => id)}
                                filter={null}
                                loading={text !== '' && !current}
                                empty={
                                    !current
                                        ? m.automation_who_find_empty({ service })
                                        : current.hasFailed
                                          ? m.automation_conditions_failed()
                                          : m.automation_who_nobody()
                                }
                                aria-label={m.automation_who_people_label()}
                                placeholder={m.automation_who_find({ service })}
                                onQueryChange={setQuery}
                                onPick={toggle}
                            />
                        </Popover>
                    </PopoverTrigger>
                )}
            </div>
        </Field>
    );
});
