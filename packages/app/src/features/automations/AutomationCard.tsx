import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { CircleCheck, CircleWarning, Workflow } from '@clowdy/icons/14';
import { flattenAutomationSteps } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useEffect } from 'react';

import { titleWhenCut } from '../../shared/titleWhenCut';
import { useOptionalProjectState, useOptionalRootStore } from '../../stores/hooks';
import { Clamp } from '../../stream/Clamp';
import { StreamPlate } from '../../stream/StreamCard';
import styles from './AutomationCard.module.css';
import { type AutomationsStore, automationsOf } from './AutomationsStore';
import { ChangeList, VerifyButtons, WhoConfirms } from './NotVerified';
import { stepTitle, triggersText } from './text';

import type { AutomationDetail } from '@clowdy/protocol';

/** The lines of a long list of changes that show until the person opens the rest. */
const CHANGE_LINES = 14;

/** An automation that an agent saved in this chat, as Cloud has it now: what waits for a confirmation, or who gave it. */
export const AutomationCard = observer(function AutomationCard({ id, name }: { id: string; name: string }) {
    const root = useOptionalRootStore();
    const project = useOptionalProjectState();
    const projectId = root && project && root.uiProjectIdFor(project.id);
    const store = root && automationsOf(root, projectId);
    if (!store || !projectId) return null;
    const ui = root.projectUi(projectId);
    const isBesideIt = ui.automations?.page === 'automation' && ui.automations.automationId === id;
    return (
        <Card
            key={id}
            id={id}
            savedName={name}
            store={store}
            onOpen={isBesideIt ? undefined : () => ui.openAutomations({ page: 'automation', automationId: id })}
        />
    );
});

const Card = observer(function Card({
    id,
    savedName,
    store,
    onOpen,
}: {
    id: string;
    savedName: string;
    store: AutomationsStore;
    onOpen?: () => void;
}) {
    useEffect(() => {
        const stopAsking = store.watch('numbers');
        const stopReading = store.followAutomation(id);
        return () => {
            stopReading();
            stopAsking();
        };
    }, [store, id]);
    const { value, failure } = store.details.get(id) ?? {};
    const isGone = failure?.kind === 'no_access';
    const automation = isGone ? undefined : value;
    const name = automation?.name ?? savedName;
    const isWaiting = automation !== undefined && automation.version !== automation.verifiedVersion;
    const Icon = isWaiting ? CircleWarning : automation ? CircleCheck : Workflow;

    return (
        <StreamPlate size="lg" settled={!isWaiting} role="group" aria-label={name} data-automation-card={id}>
            <div className={styles.head}>
                <Icon
                    aria-hidden
                    className={styles.icon}
                    data-tone={isWaiting ? 'waiting' : automation && 'confirmed'}
                />
                <div className={styles.words}>
                    <Text variant="sm" weight="medium" truncate onPointerEnter={titleWhenCut(name)}>
                        {name}
                    </Text>
                    <Text variant="sm" color="secondary" wrap="anywhere">
                        {isGone ? (
                            m.automation_gone()
                        ) : isWaiting ? (
                            <WhoConfirms store={store} automation={automation} />
                        ) : automation ? (
                            confirmedText(automation)
                        ) : failure ? (
                            m.automation_cloud_away()
                        ) : (
                            m.automation_loading_one()
                        )}
                    </Text>
                </div>
                {automation && onOpen && (
                    <Button size="sm" variant="bordered" className={styles.open} onPress={onOpen}>
                        {m.automation_open_graph()}
                    </Button>
                )}
            </div>
            {isWaiting && (
                <>
                    {automation.verifiedVersion === null ? (
                        <NewAutomationFacts automation={automation} />
                    ) : (
                        <div className={styles.changes}>
                            <Clamp lines={CHANGE_LINES} moreLabel={m.automation_all_changes()} align="start">
                                <ChangeList changes={automation.changes} />
                            </Clamp>
                        </div>
                    )}
                    <div className={styles.foot}>
                        <Text variant="sm" color="secondary" className={styles.note}>
                            {m.automation_card_waits()}
                        </Text>
                        <VerifyButtons store={store} automation={automation} />
                    </div>
                </>
            )}
        </StreamPlate>
    );
});

function confirmedText({ versions, updatedBy }: AutomationDetail): string {
    const [newest] = versions;
    const by = newest?.verifiedBy?.name ?? updatedBy.name;
    return newest?.fromVersion === undefined
        ? m.automation_confirmed_by({ name: by })
        : m.automation_put_back_by({ name: by });
}

/** A new automation has nothing to compare with, so the card says what it is. */
function NewAutomationFacts({ automation: { document, place } }: { automation: AutomationDetail }) {
    const facts = [
        [m.automation_starts(), triggersText(document.triggers)],
        [m.automation_field_device(), place?.machineName ?? document.where?.device],
        [
            m.automation_card_steps(),
            flattenAutomationSteps(document.flow)
                .map(({ step }) => stepTitle(step))
                .join(', '),
        ],
    ] as const;
    return (
        <dl className={styles.facts}>
            {facts.map(
                ([label, text]) =>
                    text && (
                        <div key={label} className={styles.fact}>
                            <Text as="dt" variant="sm" color="secondary">
                                {label}
                            </Text>
                            <Text as="dd" variant="sm" wrap="anywhere">
                                {text}
                            </Text>
                        </div>
                    )
            )}
        </dl>
    );
}
