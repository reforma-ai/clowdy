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
import * as m from '@clowdy/i18n/messages';
import { ChevronDown } from '@clowdy/icons/8';
import { cn } from '@clowdy/lib';
import { useState } from 'react';

import { i18nDaemon } from '../../../shared/i18nDaemon';
import { useDraftField } from '../useDraftField';
import styles from './ProviderSettings.module.css';
import { formatEnv, parseEnv } from './providerView';

import type { AgentInfo, AgentSetting, ContextLimit } from '@clowdy/protocol';
import type { useAgentCommands } from './useAgentCommands';

interface SettingsProps {
    agent: AgentInfo;
    commands: ReturnType<typeof useAgentCommands>;
}

function AdvancedTrigger() {
    const { state } = useCollapsible();

    return (
        <CollapsibleTrigger asChild>
            <Button type="button" variant="inline" color="secondary" size="sm" className={styles.trigger}>
                {m.desktop_advanced()}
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
            ? { text: m.desktop_settings_provider_custom_path_desc() }
            : { text: m.desktop_settings_provider_path_missing(), tone: 'warning' };
    }

    return foundPath
        ? { text: m.desktop_settings_provider_path_default() }
        : { text: m.desktop_settings_provider_path_not_found(), tone: 'warning' };
}

/**
 * Advanced, folded until asked: where the program is, and the environment it starts with. The boxes show what the daemon saved
 * (`agent.overrides`) and follow it when it changes; what the person has typed and not saved is a draft that stays until it is saved or
 * typed away.
 */
export function ProviderAdvanced({ agent, commands }: SettingsProps) {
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
                <SettingsLayout.Row
                    stacked
                    title={m.desktop_settings_copy_program()}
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
                            {m.desktop_settings_copy_reset()}
                        </Button>
                    </div>
                </SettingsLayout.Row>

                <SettingsLayout.Row
                    stacked
                    title={m.desktop_settings_copy_environment()}
                    description={m.desktop_settings_provider_environment_desc()}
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
                                {m.common_save()}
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

/** `450K`, `1M`: the short form the agents' own tools use. */
function limitLabel(limit: ContextLimit): string {
    if (limit === 'auto') return m.desktop_settings_provider_context_limit_auto();

    return limit >= 1_000_000 ? `${limit / 1_000_000}M` : `${limit / 1000}K`;
}

/** How full a conversation gets before the agent compacts it. */
function ContextLimitRow({
    limit,
    commands,
}: Pick<SettingsProps, 'commands'> & { limit: NonNullable<AgentInfo['contextLimit']> }) {
    const items = (['auto', ...limit.options] satisfies ContextLimit[]).map(value => ({
        id: String(value),
        value,
        label:
            value === limit.default
                ? m.desktop_settings_provider_context_limit_default({ limit: limitLabel(value) })
                : limitLabel(value),
    }));

    return (
        <SettingsLayout.Row
            as="li"
            title={m.desktop_settings_provider_context_limit()}
            description={m.desktop_settings_provider_context_limit_desc()}
        >
            <Select
                size="sm"
                aria-label={m.desktop_settings_provider_context_limit()}
                isDisabled={commands.pending.has('contextLimit')}
                items={items}
                selectedKey={String(limit.value)}
                onSelectionChange={(key: unknown) => {
                    const item = items.find(candidate => candidate.id === key);
                    if (item && item.value !== limit.value) void commands.setContextLimit(item.value);
                }}
            >
                {item => <ListBoxItem id={item.id} text={item.label} />}
            </Select>
        </SettingsLayout.Row>
    );
}

/** The agent's own settings as switches, then its context limit where it takes one. */
export function ProviderSettings({
    name,
    settings,
    contextLimit,
    commands,
}: Pick<SettingsProps, 'commands'> & {
    name: string;
    settings: AgentSetting[];
    contextLimit?: AgentInfo['contextLimit'];
}) {
    return (
        <ul className={styles.list} aria-label={m.desktop_provider_settings({ name })}>
            {settings.map(setting => (
                <SettingsLayout.Row
                    key={setting.id}
                    as="li"
                    title={i18nDaemon(setting.label, setting.labelMessage)}
                    description={
                        setting.description === undefined
                            ? undefined
                            : i18nDaemon(setting.description, setting.descriptionMessage)
                    }
                >
                    <Switch
                        size="sm"
                        isSelected={setting.value}
                        isPending={commands.pending.has(`setting:${setting.id}`)}
                        onChange={value => void commands.setSetting(setting.id, value)}
                    />
                </SettingsLayout.Row>
            ))}
            {contextLimit && <ContextLimitRow limit={contextLimit} commands={commands} />}
        </ul>
    );
}
