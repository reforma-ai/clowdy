import { Button } from '@clowdy/components/Button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger, useCollapsible } from '@clowdy/components/Collapsible';
import { Input } from '@clowdy/components/Input';
import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Show } from '@clowdy/components/Show';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { Textarea } from '@clowdy/components/Textarea';
import { ChevronDown } from '@clowdy/icons/8';
import { cn } from '@clowdy/lib';
import { followedPreset, PERMISSION_PRESET_NAMES } from '@clowdy/protocol';
import { useState } from 'react';

import { useDraftField } from '../useDraftField';
import styles from './ProviderSettings.module.css';
import { formatEnv, parseEnv } from './providerView';

import type { AgentInfo, AgentSetting, PermissionPresetId } from '@clowdy/protocol';
import type { useAgentCommands } from './useAgentCommands';

interface SettingsProps {
    agent: AgentInfo;
    commands: ReturnType<typeof useAgentCommands>;
}

interface AdvancedProps extends SettingsProps {
    /** Whether the agent is switched on and installed: only then has it permissions to choose. */
    isOn?: boolean;
}

function AdvancedTrigger() {
    const { state } = useCollapsible();

    return (
        <CollapsibleTrigger asChild>
            <Button type="button" variant="inline" color="secondary" size="sm" className={styles.trigger}>
                Advanced
                <ChevronDown className={cn('chevron', 'next')} aria-expanded={state.isExpanded} aria-hidden />
            </Button>
        </CollapsibleTrigger>
    );
}

function AdvancedPanel({ children }: { children: React.ReactNode }) {
    const { state } = useCollapsible();

    return (
        <Show when={state.isExpanded}>
            <CollapsibleContent className={styles.advanced}>{children}</CollapsibleContent>
        </Show>
    );
}

/**
 * The line under Program: which program Clowdy starts, and what the box is for. The path itself is in the box (the one the person chose)
 * or its placeholder (the one Clowdy found), so the line does not repeat it.
 */
function programNoteOf(savedPath: string, foundPath: string | undefined): { text: string; tone?: 'warning' } {
    if (savedPath) {
        return foundPath
            ? { text: 'Clowdy uses this one instead of the one it found. Reset to go back.' }
            : { text: "There's no program at this path. Fix it, or reset to the one Clowdy finds.", tone: 'warning' };
    }

    return foundPath
        ? { text: 'Clowdy uses the one it found on this computer. Enter a path to use another.' }
        : { text: "Clowdy couldn't find it on this computer. Enter the path to the program.", tone: 'warning' };
}

/**
 * Advanced, folded until asked: the agent's own permission choice, where the program is, and the environment it starts with. The boxes show what the daemon saved
 * (`agent.overrides`) and follow it when it changes; what the person has typed and not saved is a draft that stays until it is saved or
 * typed away.
 */
export function ProviderAdvanced({ agent, commands, isOn }: AdvancedProps) {
    const savedPath = agent.overrides?.path ?? '';
    const savedEnv = agent.overrides?.env ? formatEnv(agent.overrides.env) : '';
    // Saved on blur or Enter, as a project's name is. An empty box goes back to the program Clowdy finds. A refused path stays in the box.
    const path = useDraftField(savedPath, async draft => {
        const next = draft.trim();

        // Nothing to save: the same path, or an empty box when none is saved.
        return next === savedPath || commands.setPath(next || null);
    });
    const [envDraft, setEnvDraft] = useState<string>();
    const env = envDraft ?? savedEnv;
    const parsed = parseEnv(env);
    const envError = env.trim() && !parsed.ok ? parsed.message : undefined;
    const programNote = programNoteOf(savedPath, agent.path);
    const canReset = Boolean(savedPath) || (path.draft !== undefined && path.draft !== savedPath);

    const reset = async () => {
        if (savedPath && !(await commands.setPath(null))) return;

        path.clear();
    };

    return (
        <Collapsible>
            <AdvancedTrigger />
            <AdvancedPanel>
                {isOn && <PermissionPresets agent={agent} commands={commands} />}

                <SettingsLayout.Row
                    stacked
                    inset={false}
                    title="Program"
                    description={<Text color={programNote.tone ?? 'secondary'}>{programNote.text}</Text>}
                >
                    <div className={styles.inputs}>
                        <Input
                            {...path.fieldProps}
                            type="text"
                            variant="bordered"
                            size="sm"
                            placeholder={(!savedPath && agent.path) || '/path/to/program'}
                        />
                        {/* A press keeps the focus in the box, so the box does not save what Reset is about to throw away. */}
                        <Button
                            variant="bordered"
                            size="sm"
                            preventFocusOnPress
                            isDisabled={!canReset || commands.pending.has('path')}
                            onPress={() => void reset()}
                        >
                            Reset
                        </Button>
                    </div>
                </SettingsLayout.Row>

                <SettingsLayout.Row
                    stacked
                    inset={false}
                    title="Environment"
                    description="Variables the program starts with, one KEY=VALUE per line. An empty box clears them. They apply to the next run."
                    footer={
                        <div className={styles.envFooter}>
                            {envError && (
                                <Text variant="sm" color="danger" role="alert">
                                    {envError}
                                </Text>
                            )}
                            <Button
                                variant="bordered"
                                size="sm"
                                isDisabled={envDraft === undefined || !parsed.ok}
                                isPending={commands.pending.has('env')}
                                onPress={() =>
                                    parsed.ok &&
                                    void commands.setEnv(parsed.env).then(ok => ok && setEnvDraft(undefined))
                                }
                            >
                                Save
                            </Button>
                        </div>
                    }
                >
                    <Textarea
                        variant="bordered"
                        size="sm"
                        placeholder={agent.envExample ?? 'KEY=VALUE\nANOTHER_KEY=VALUE'}
                        rows={3}
                        value={env}
                        isInvalid={Boolean(envError)}
                        onChange={text => setEnvDraft(text === savedEnv ? undefined : text)}
                    />
                </SettingsLayout.Row>
            </AdvancedPanel>
        </Collapsible>
    );
}

/** The agent's own settings as switches. Nothing for an agent that has none. */
export function ProviderSettings({
    name,
    settings,
    commands,
}: Pick<SettingsProps, 'commands'> & { name: string; settings: AgentSetting[] }) {
    return (
        <ul className={styles.list} aria-label={`${name} settings`}>
            {settings.map(setting => (
                <SettingsLayout.Row
                    key={setting.id}
                    as="li"
                    inset={false}
                    title={setting.label}
                    description={setting.description}
                >
                    <Switch
                        size="sm"
                        isSelected={setting.value}
                        isPending={commands.pending.has(`setting:${setting.id}`)}
                        onChange={value => void commands.setSetting(setting.id, value)}
                    />
                </SettingsLayout.Row>
            ))}
        </ul>
    );
}

/** The key of the line that hands the choice back to Settings > Chat, among the agent's own presets. */
const FOLLOW = '$follow';

/** What following the global choice comes to for this agent, in a phrase: its own words when it has no such preset. */
function followNote(agent: AgentInfo, permissions: NonNullable<AgentInfo['permissions']>): string {
    const followed = followedPreset(
        permissions.presets.map(preset => preset.id),
        permissions.global
    );

    return followed === permissions.global
        ? `${PERMISSION_PRESET_NAMES[followed]}, as chosen in Settings`
        : `${PERMISSION_PRESET_NAMES[permissions.global]} is not available in ${agent.name}, so ${PERMISSION_PRESET_NAMES[followed]}`;
}

/**
 * What this agent may do without asking: the global choice of Settings > Chat, unless the person picks a preset of its own here. The presets are the
 * provider's, saved by id and shown again after the agent is read.
 */
export function PermissionPresets({ agent, commands }: SettingsProps) {
    const { permissions } = agent;

    if (!permissions || permissions.presets.length === 0) return null;

    const selected = permissions.value ?? FOLLOW;
    const isPending = commands.pending.has('permission');
    const own = permissions.presets.map(preset => ({ ...preset, key: preset.id as string }));
    // Retain an unfamiliar saved value until the person chooses an offered preset.
    const known = permissions.value === undefined || own.some(preset => preset.key === permissions.value);
    const items = [
        { key: FOLLOW, name: 'Follow the global choice', description: followNote(agent, permissions) },
        ...(known ? [] : [{ key: selected, name: selected, description: '' }]),
        ...own,
    ];

    return (
        <SettingsLayout.Row
            inset={false}
            title="Permissions"
            description="What the agent may do without asking"
            aria-busy={isPending || undefined}
        >
            <Select
                size="sm"
                aria-label="Permissions"
                items={items}
                selectedKey={selected}
                valueDisplay="text"
                popoverClassName={styles.permissionMenu}
                onSelectionChange={(key: unknown) => {
                    if (isPending) return;

                    if (key === FOLLOW) {
                        if (permissions.value !== undefined) void commands.setPermission(null);
                    } else if (permissions.presets.some(preset => preset.id === key)) {
                        void commands.setPermission(key as PermissionPresetId);
                    }
                }}
            >
                {preset => (
                    <ListBoxItem id={preset.key} text={preset.name} stacked>
                        <Text slot="label">{preset.name}</Text>
                        <Text slot="description" className={styles.permissionDescription}>
                            {preset.description}
                        </Text>
                    </ListBoxItem>
                )}
            </Select>
        </SettingsLayout.Row>
    );
}
