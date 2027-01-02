import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { Dialog } from '@clowdy/components/Modal';
import { DialogLayout, openConfirmModal } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { Textarea } from '@clowdy/components/Textarea';
import { toast } from '@clowdy/components/Toast';
import { formatList } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { Close } from '@clowdy/icons/12';
import { Eye, Plus, Sliders } from '@clowdy/icons/14';
import { DELEGATION_TOOL_CATEGORIES, delegationRoleMessages } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { i18nDaemon } from '../../../shared/i18nDaemon';
import { useAgents } from '../../../stores';
import { ModelPicker, type PickerProvider } from '../../chats/ModelPicker';
import { legalEffort, levelLabel, modelRow } from '../../chats/modelSelection';
import { useModelChoice } from '../../chats/useModelChoice';
import styles from './RoleList.module.css';
import { changedRole, type RoleField } from './roleChanges';

import type {
    AgentInfo,
    ClaudeNativeToolCategory,
    DelegationRoleProfile,
    DelegationTool,
    DelegationToolCategory,
    DelegationToolDeny,
} from '@clowdy/protocol';
import type { ModelChoice } from '../../chats/modelSelection';

type RoleModel = NonNullable<DelegationRoleProfile['models']>[number];
const sameModel = (a: ModelChoice, b: ModelChoice) =>
    a.engine === b.engine && a.model === b.model && a.effort === b.effort;

/** The models of a role in one line, or where they come from when it has none. */
function roleModelSummary(profile: DelegationRoleProfile, providers: readonly PickerProvider[]): string {
    if (!profile.models?.length)
        return profile.id === 'default'
            ? m.desktop_settings_delegation_inherit_parent()
            : m.desktop_settings_delegation_inherit_default();
    return profile.models
        .map(choice => {
            const models = providers.find(provider => provider.id === choice.engine)?.list.models;
            const model = models && modelRow(models.models, choice.model);
            const effort = model ? legalEffort(model, choice.effort) : choice.effort;
            return [model?.name ?? choice.model, effort && levelLabel(effort)].filter(Boolean).join(' ');
        })
        .join(', ');
}

function RoleModels({
    label,
    selected,
    providers,
    isReadOnly,
    update,
}: {
    label: string;
    selected: RoleModel[];
    providers: readonly PickerProvider[];
    isReadOnly: boolean;
    update: (pool: RoleModel[]) => void;
}) {
    // Keep the add picker anchored to its button while the new model's effort is being adjusted.
    const [draft, setDraft] = useState<ModelChoice>();
    const added = useRef<RoleModel | undefined>(undefined);
    function pick(choice: ModelChoice, previous?: RoleModel, adding = false) {
        if (!choice.model) return;
        const next: RoleModel = { kind: 'model', ...choice, model: choice.model };
        const index = previous ? selected.findIndex(model => sameModel(model, previous)) : -1;
        if (selected.some((model, i) => i !== index && sameModel(model, next))) {
            toast.info({ message: m.desktop_settings_delegation_model_duplicate() });
            return;
        }
        if (index < 0 && !adding) return;
        if (adding) added.current = next;
        update(index < 0 ? [...selected, next] : selected.map((model, i) => (i === index ? next : model)));
    }
    return (
        <div className={styles.modelPool}>
            {selected.map((model, index) => (
                <div className={styles.modelChip} key={index}>
                    <ModelPicker
                        label={m.desktop_settings_delegation_model_select({ role: label })}
                        choice={model}
                        providers={providers}
                        direct
                        disabled={isReadOnly}
                        onPick={choice => pick(choice, model)}
                    />
                    {!isReadOnly && (
                        <Button
                            className={styles.removeModel}
                            size="xs"
                            variant="ghost"
                            iconOnly
                            aria-label={m.desktop_settings_delegation_model_remove({
                                role: label,
                                model: [model.model, model.effort && levelLabel(model.effort)]
                                    .filter(Boolean)
                                    .join(', '),
                            })}
                            onPress={() => update(selected.filter(choice => !sameModel(choice, model)))}
                        >
                            <Close aria-hidden="true" />
                        </Button>
                    )}
                </div>
            ))}
            {!isReadOnly && (
                <ModelPicker
                    label={label}
                    triggerText={m.desktop_settings_delegation_add_model()}
                    choice={draft ?? { engine: providers[0]?.id ?? '' }}
                    providers={providers}
                    direct
                    disabled={providers.length === 0}
                    onOpenChange={open => {
                        if (open) {
                            added.current = undefined;
                            setDraft(undefined);
                        }
                    }}
                    onPick={choice => {
                        setDraft(choice);
                        pick(choice, added.current, true);
                    }}
                />
            )}
        </div>
    );
}

/** The deny list as it is saved: absent when nothing is denied, so an untouched role stays unrestricted. */
function denyOf({
    categories = [],
    tools = [],
    claude = [],
}: {
    categories?: DelegationToolCategory[];
    tools?: DelegationTool[];
    claude?: ClaudeNativeToolCategory[];
}): DelegationToolDeny | undefined {
    if (!categories.length && !tools.length && !claude.length) return undefined;
    return {
        ...(categories.length && { categories }),
        ...(tools.length && { tools }),
        ...(claude.length && { claude }),
    };
}

const toolLabels = (): Record<DelegationToolCategory, string> => ({
    tasks: m.desktop_settings_delegation_allow_tasks(),
    threads: m.desktop_settings_delegation_allow_threads(),
    workflows: m.desktop_settings_delegation_allow_workflows(),
    automations: m.desktop_settings_delegation_allow_automations(),
    chats: m.desktop_settings_delegation_allow_chats(),
    coordination: m.desktop_settings_delegation_allow_coordination(),
    images: m.desktop_settings_delegation_allow_images(),
    browser: m.desktop_settings_delegation_allow_browser(),
    git: m.desktop_settings_delegation_allow_git(),
});

function RoleToolDeny({
    deny,
    isReadOnly,
    onChange,
}: {
    deny: DelegationToolDeny | undefined;
    isReadOnly: boolean;
    onChange: (deny: DelegationToolDeny | undefined) => void;
}) {
    const categories = deny?.categories ?? [];
    const tools = deny?.tools ?? [];
    const labels = toolLabels();
    // Keep previously configured restrictions visible so they can be cleared.
    const visibleClowdyCategories = DELEGATION_TOOL_CATEGORIES.filter(
        category =>
            (category.id !== 'coordination' && category.id !== 'git') ||
            categories.includes(category.id) ||
            category.tools.some(tool => tools.includes(tool))
    );
    return (
        <Box gap="md" role="group" aria-label={m.desktop_settings_delegation_commands()}>
            <Box gap="xxs">
                <Text variant="heading-5">{m.desktop_settings_delegation_commands()}</Text>
                <Text variant="sm" color="secondary">
                    {m.desktop_settings_delegation_commands_desc()}
                </Text>
            </Box>
            <Box gap="sm">
                {visibleClowdyCategories.map(category => {
                    const whole = categories.includes(category.id);
                    const some = !whole && category.tools.some(tool => tools.includes(tool));
                    return (
                        <Box key={category.id} gap="xs">
                            <Switch
                                size="sm"
                                isDisabled={isReadOnly}
                                isSelected={!whole && !some}
                                onChange={allowed =>
                                    onChange(
                                        denyOf({
                                            ...deny,
                                            categories: allowed
                                                ? categories.filter(item => item !== category.id)
                                                : [...categories.filter(item => item !== category.id), category.id],
                                            // An explicit category choice replaces legacy individual denials.
                                            tools: tools.filter(
                                                tool => !(category.tools as readonly string[]).includes(tool)
                                            ),
                                        })
                                    )
                                }
                            >
                                <Text variant="sm">{labels[category.id]}</Text>
                            </Switch>
                            {some && (
                                <Text variant="xs" color="secondary" className={styles.partialNote}>
                                    {m.desktop_settings_delegation_commands_partial()}
                                </Text>
                            )}
                        </Box>
                    );
                })}
            </Box>
        </Box>
    );
}

type ContextPart = 'skillCatalog' | 'mcpServers';

const CONTEXT_PARTS: readonly {
    id: ContextPart;
    label: () => string;
    legacyNotice: (input: { agents: string }) => string;
}[] = [
    {
        id: 'skillCatalog',
        label: m.desktop_settings_delegation_include_skills,
        legacyNotice: m.desktop_settings_delegation_legacy_skills,
    },
    {
        id: 'mcpServers',
        label: m.desktop_settings_delegation_load_mcp,
        legacyNotice: m.desktop_settings_delegation_legacy_mcp,
    },
];

const names = (agents: readonly AgentInfo[]) =>
    formatList(
        agents.map(agent => agent.name),
        { type: 'conjunction' }
    );

/**
 * The role with one part of its context chosen for every agent: the policy leaves it out or keeps it, and the choices older versions saved for that part
 * by agent are cleared, since the switch now decides it. The other part keeps what was saved.
 */
function withContextPart(
    role: DelegationRoleProfile,
    part: ContextPart,
    included: boolean
): Pick<DelegationRoleProfile, 'context' | 'contextPolicy'> {
    const { [part]: _policy, ...policy } = role.contextPolicy ?? {};
    const nextPolicy = { ...policy, ...(!included && { [part]: false }) };
    const context = Object.entries(role.context ?? {}).flatMap(([agent, choice]) => {
        const { [part]: _legacy, ...rest } = choice;
        return Object.keys(rest).length ? [[agent, rest] as const] : [];
    });
    return {
        ...(context.length && { context: Object.fromEntries(context) }),
        ...(Object.keys(nextPolicy).length && { contextPolicy: nextPolicy }),
    };
}

function RoleContext({
    role,
    agents,
    isReadOnly,
    onChange,
}: {
    role: DelegationRoleProfile;
    agents: readonly AgentInfo[];
    isReadOnly: boolean;
    onChange: (context: Pick<DelegationRoleProfile, 'context' | 'contextPolicy'>) => void;
}) {
    return (
        <Box gap="md" role="group" aria-label={m.desktop_settings_delegation_context()}>
            <Box gap="xxs">
                <Text variant="heading-5">{m.desktop_settings_delegation_context()}</Text>
                <Text variant="sm" color="secondary">
                    {m.desktop_settings_delegation_context_desc()}
                </Text>
            </Box>
            {CONTEXT_PARTS.map(part => {
                const supported = agents.filter(agent => agent.roleContext?.[part.id]);
                // Choices saved per agent by an older version still apply until this switch is used.
                const legacy = Object.entries(role.context ?? {})
                    .filter(([, choice]) => choice[part.id] !== undefined)
                    .map(([id]) => agents.find(agent => agent.id === id) ?? ({ id, name: id } as AgentInfo));
                const notes = part.id === 'mcpServers' ? supported.filter(agent => agent.roleContext?.note) : [];
                return (
                    <Box key={part.id} gap="xs">
                        <Switch
                            size="sm"
                            isDisabled={isReadOnly}
                            isSelected={role.contextPolicy?.[part.id] !== false && !legacy.length}
                            onChange={included => onChange(withContextPart(role, part.id, included))}
                        >
                            <Text variant="sm">{part.label()}</Text>
                        </Switch>
                        <Box gap="xxs" className={styles.partialNote}>
                            <Text variant="xs" color="secondary">
                                {supported.length
                                    ? m.desktop_settings_delegation_supported_agents({ agents: names(supported) })
                                    : m.desktop_settings_delegation_unsupported_context()}
                            </Text>
                            {part.id === 'mcpServers' && (
                                <Text variant="xs" color="secondary">
                                    {m.desktop_settings_delegation_keep_clowdy()}
                                </Text>
                            )}
                            {notes.map(agent => (
                                <Text key={agent.id} variant="xs" color="secondary">
                                    {agent.roleContext?.note}
                                </Text>
                            ))}
                            {role.contextPolicy?.[part.id] !== false && legacy.length > 0 && (
                                <Text variant="xs" color="secondary">
                                    {part.legacyNotice({ agents: names(legacy) })}
                                </Text>
                            )}
                        </Box>
                    </Box>
                );
            })}
        </Box>
    );
}

/** A field that two people changed, and what it is now. The switches are told by the ones that are on. */
function roleFieldNow(
    role: DelegationRoleProfile,
    field: RoleField,
    providers: readonly PickerProvider[]
): { name: string; value: string } {
    const list = (items: string[]) => (items.length ? formatList(items, { type: 'conjunction' }) : '');
    switch (field) {
        case 'label':
            return { name: m.desktop_settings_copy_name(), value: role.label };
        case 'description':
            return { name: m.desktop_settings_delegation_role_when(), value: role.description };
        case 'instructions':
            return {
                name: m.desktop_settings_delegation_role_instructions_heading(),
                value: role.instructions ?? '',
            };
        case 'models':
            return { name: m.desktop_settings_delegation_pool(), value: roleModelSummary(role, providers) };
        case 'assignable':
            return { name: m.desktop_settings_delegation_assignable(), value: '' };
        case 'deny': {
            const labels = toolLabels();
            const allowed = DELEGATION_TOOL_CATEGORIES.filter(({ id }) => !role.deny?.categories?.includes(id));
            return { name: m.desktop_settings_delegation_commands(), value: list(allowed.map(({ id }) => labels[id])) };
        }
        case 'context':
        case 'contextPolicy':
            return {
                name: m.desktop_settings_delegation_context(),
                value: list(
                    CONTEXT_PARTS.filter(({ id }) => role.contextPolicy?.[id] !== false).map(({ label }) => label())
                ),
            };
    }
}

interface RoleListProps {
    /** Absent while they are read. */
    roles: readonly DelegationRoleProfile[] | undefined;
    /** Absent: the roles can only be read. Answers whether the editor may close. */
    onSave?: (role: DelegationRoleProfile, modelsChanged: boolean) => boolean | Promise<boolean>;
    onRemove?: (id: string) => boolean | Promise<boolean>;
    /** Brings back the built-in roles that were removed. Absent when none was. */
    onRestore?: () => void;
    /** What else can be done with the list, after Add. */
    actions?: ReactNode;
    /** Whose models are offered, when there is a choice. */
    modelsDevice?: ReactNode;
    /** No device can be reached that would say which models there are. */
    hasNoDevice?: boolean;
    /** Said under the models of a role. */
    modelsNote?: string;
    /** Tasks can be assigned to the roles of this list, those that allow it. */
    canBeAssigned?: boolean;
}

/** The rows of a list of roles with their editor: those of a device, and those of an Organization. */
export const RoleList = observer(function RoleList({
    roles,
    onSave,
    onRemove,
    onRestore,
    actions,
    modelsDevice,
    hasNoDevice,
    modelsNote,
    canBeAssigned,
}: RoleListProps) {
    const { providers } = useModelChoice({ chat: undefined, made: undefined, run: undefined });
    const [editing, setEditing] = useState<DelegationRoleProfile>();

    useEffect(() => {
        const engines = new Set(roles?.flatMap(role => role.models?.map(model => model.engine) ?? []));
        for (const provider of providers) {
            if (engines.has(provider.id)) void provider.list.load();
        }
    }, [roles, providers]);

    const close = () => setEditing(undefined);

    return (
        <>
            <SettingsLayout.Card divided>
                {roles?.map(role => {
                    const messages = delegationRoleMessages(role);
                    const label = i18nDaemon(role.label, messages.labelMessage);
                    const open = onSave
                        ? m.desktop_settings_delegation_configure_role({ role: label })
                        : m.org_roles_view({ role: label });
                    return (
                        <SettingsLayout.Row
                            key={role.id}
                            title={label}
                            description={i18nDaemon(role.description, messages.descriptionMessage)}
                        >
                            <Text variant="xs" color="secondary" className={styles.roleSummary} wrap="anywhere">
                                {roleModelSummary(role, providers)}
                            </Text>
                            <Button
                                size="sm"
                                variant="filling"
                                iconOnly
                                aria-label={open}
                                tooltip={open}
                                onPress={() => setEditing(role)}
                            >
                                {onSave ? <Sliders aria-hidden="true" /> : <Eye aria-hidden="true" />}
                            </Button>
                        </SettingsLayout.Row>
                    );
                })}
            </SettingsLayout.Card>
            {onSave && (
                <SettingsLayout.ListActions>
                    <Button
                        size="sm"
                        isDisabled={!roles}
                        onPress={() => setEditing({ id: `role-${crypto.randomUUID()}`, label: '', description: '' })}
                    >
                        <Plus aria-hidden="true" />
                        {m.desktop_settings_delegation_add_custom()}
                    </Button>
                    {actions}
                    {onRestore && (
                        <Button className={styles.restoreRoles} size="sm" onPress={onRestore}>
                            {m.desktop_settings_delegation_restore()}
                        </Button>
                    )}
                </SettingsLayout.ListActions>
            )}
            <Dialog
                name="delegation-role"
                class={styles.roleWindow}
                width={520}
                isOpen={editing !== undefined}
                onOpenChange={open => {
                    if (!open) close();
                }}
                closeButton
                closeOnEscape
                clickOut
            >
                {editing && (
                    <RoleEditor
                        key={editing.id}
                        role={editing}
                        now={roles?.find(({ id }) => id === editing.id)}
                        providers={providers}
                        modelsDevice={modelsDevice}
                        hasNoDevice={hasNoDevice}
                        modelsNote={modelsNote}
                        canBeAssigned={canBeAssigned}
                        onSave={onSave}
                        onRemove={onRemove}
                        onClose={close}
                    />
                )}
            </Dialog>
        </>
    );
});

const RoleEditor = observer(function RoleEditor({
    role,
    now,
    providers,
    modelsDevice,
    hasNoDevice,
    modelsNote,
    canBeAssigned,
    onSave,
    onRemove,
    onClose,
}: Pick<RoleListProps, 'modelsDevice' | 'hasNoDevice' | 'modelsNote' | 'canBeAssigned' | 'onSave' | 'onRemove'> & {
    role: DelegationRoleProfile;
    /** The role as the list has it now: others can change it while it is edited. Absent for a new one, and for one that was removed. */
    now: DelegationRoleProfile | undefined;
    providers: readonly PickerProvider[];
    onClose: () => void;
}) {
    const { status, agents } = useAgents();
    const [opened] = useState(role);
    const [isNew] = useState(now === undefined);
    const [draft, setDraft] = useState(role);
    const [modelsChanged, setModelsChanged] = useState(false);
    const [isSaving, setIsSaving] = useState(false);
    const isReadOnly = !onSave;
    const changed = changedRole(opened, { ...draft, label: draft.label.trim() }, now);
    const conflicts = changed.conflicts.map(field => roleFieldNow(now!, field, providers));
    // A built-in role nobody renamed is read in the language of the person. In the editor it is the text that is saved.
    const messages = isReadOnly ? delegationRoleMessages(draft) : {};

    const closeWhenDone = async (done: boolean | Promise<boolean>) => {
        // What is done at once closes at once.
        if (done === true) return onClose();
        setIsSaving(true);
        try {
            if (await done) onClose();
        } finally {
            setIsSaving(false);
        }
    };

    return (
        <DialogLayout
            className={isReadOnly ? undefined : styles.roleEditor}
            title={
                isReadOnly
                    ? i18nDaemon(draft.label, messages.labelMessage)
                    : isNew
                      ? m.desktop_settings_delegation_add_role()
                      : m.desktop_settings_delegation_edit_role()
            }
            actions={
                onSave && (
                    <>
                        {draft.id !== 'default' && !isNew && onRemove && (
                            <Button
                                className={styles.removeRole}
                                color="danger"
                                variant="ghost"
                                isDisabled={isSaving}
                                onPress={() =>
                                    openConfirmModal({
                                        title: m.desktop_settings_delegation_remove_role(),
                                        message: m.desktop_settings_delegation_remove_role_message(),
                                        confirmLabel: m.common_remove(),
                                        destructive: true,
                                        initialFocus: 'cancel',
                                        onConfirm: () => void closeWhenDone(onRemove(draft.id)),
                                    })
                                }
                            >
                                {m.common_remove()}
                            </Button>
                        )}
                        <Button
                            color="contrast"
                            isDisabled={!draft.label.trim()}
                            isPending={isSaving}
                            onPress={() => void closeWhenDone(onSave(changed.role, modelsChanged))}
                        >
                            {m.desktop_settings_delegation_save_role()}
                        </Button>
                    </>
                )
            }
        >
            {!isReadOnly && !isNew && !now && (
                <Text variant="sm" color="danger" role="alert">
                    {m.org_roles_conflict_removed()}
                </Text>
            )}
            {!isReadOnly && conflicts.length > 0 && (
                <Box gap="sm" role="alert">
                    <Text variant="sm" color="danger">
                        {m.org_roles_conflict()}
                    </Text>
                    {conflicts.map(({ name, value }) => (
                        <Box key={name} gap="xxs">
                            <Text variant="xs" color="secondary">
                                {name}
                            </Text>
                            <Text variant="sm" wrap="anywhere" className={styles.theirs}>
                                {value || m.desktop_workspace_none()}
                            </Text>
                        </Box>
                    ))}
                </Box>
            )}
            {!isReadOnly && (
                <FormField layout="vertical">
                    <FormField.Label>{m.desktop_settings_copy_name()}</FormField.Label>
                    <Input
                        type="text"
                        aria-label={m.desktop_settings_delegation_role_name()}
                        placeholder={m.desktop_settings_delegation_role_name_example()}
                        value={draft.label}
                        maxLength={100}
                        onChange={label => setDraft({ ...draft, label })}
                    />
                </FormField>
            )}
            <FormField layout="vertical">
                <FormField.Label>{m.desktop_settings_delegation_role_when()}</FormField.Label>
                {isReadOnly ? (
                    <Text variant="sm">{i18nDaemon(draft.description, messages.descriptionMessage)}</Text>
                ) : (
                    <>
                        <FormField.Description>{m.desktop_settings_delegation_role_when_desc()}</FormField.Description>
                        <Textarea
                            aria-label={m.desktop_settings_delegation_role_desc()}
                            placeholder={m.desktop_settings_delegation_role_desc_example()}
                            value={draft.description}
                            rows={3}
                            maxLength={2000}
                            onChange={description => setDraft({ ...draft, description })}
                        />
                    </>
                )}
            </FormField>
            {(!isReadOnly || draft.instructions) && (
                <FormField layout="vertical">
                    <FormField.Label>{m.desktop_settings_delegation_role_instructions_heading()}</FormField.Label>
                    {!isReadOnly && (
                        <FormField.Description>
                            {m.desktop_settings_delegation_role_instructions_desc()}
                        </FormField.Description>
                    )}
                    <Textarea
                        aria-label={m.desktop_settings_delegation_role_instructions()}
                        placeholder={m.desktop_settings_delegation_role_instructions_example()}
                        value={draft.instructions ?? ''}
                        rows={5}
                        maxLength={20000}
                        isReadOnly={isReadOnly}
                        onChange={instructions => setDraft({ ...draft, instructions })}
                    />
                </FormField>
            )}
            <FormField layout="vertical">
                <FormField.Label>{m.desktop_settings_delegation_pool()}</FormField.Label>
                <FormField.Description>
                    {isReadOnly ? (
                        !draft.models?.length && roleModelSummary(draft, providers)
                    ) : (
                        <>
                            {draft.id === 'default'
                                ? m.desktop_settings_delegation_pool_parent()
                                : m.desktop_settings_delegation_pool_default()}
                            {'. '}
                            {m.desktop_settings_delegation_pool_usage()} {modelsNote}
                        </>
                    )}
                </FormField.Description>
                {!isReadOnly && modelsDevice}
                {(!isReadOnly || !!draft.models?.length) && (
                    <RoleModels
                        label={draft.label}
                        selected={draft.models ?? []}
                        providers={providers}
                        isReadOnly={isReadOnly}
                        update={models => {
                            setModelsChanged(true);
                            setDraft({ ...draft, models });
                        }}
                    />
                )}
                {!isReadOnly && hasNoDevice && providers.length === 0 && (
                    <Text variant="xs" color="secondary">
                        {m.org_roles_models_need_device()}
                    </Text>
                )}
                {status === 'ready' &&
                    providers.length > 0 &&
                    draft.models?.some(model => !providers.some(provider => provider.id === model.engine)) && (
                        <Text variant="xs" color="secondary">
                            {m.desktop_settings_delegation_provider_unavailable()}
                        </Text>
                    )}
            </FormField>
            {canBeAssigned && draft.id !== 'default' && (
                <Box gap="xs">
                    <Switch
                        size="sm"
                        isDisabled={isReadOnly}
                        isSelected={draft.assignable === true}
                        onChange={allowed => {
                            const { assignable: _previous, ...rest } = draft;
                            setDraft({ ...rest, ...(allowed && { assignable: true }) });
                        }}
                    >
                        <Text variant="sm">{m.desktop_settings_delegation_assignable()}</Text>
                    </Switch>
                    <Text variant="xs" color="secondary" className={styles.partialNote}>
                        {m.desktop_settings_delegation_assignable_desc()}
                    </Text>
                </Box>
            )}
            <RoleToolDeny
                deny={draft.deny}
                isReadOnly={isReadOnly}
                onChange={deny => {
                    const { deny: _previous, ...rest } = draft;
                    setDraft({ ...rest, ...(deny && { deny }) });
                }}
            />
            <RoleContext
                role={draft}
                agents={agents}
                isReadOnly={isReadOnly}
                onChange={context => {
                    const { context: _context, contextPolicy: _policy, ...rest } = draft;
                    setDraft({ ...rest, ...context });
                }}
            />
        </DialogLayout>
    );
});
