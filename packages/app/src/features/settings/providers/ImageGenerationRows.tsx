import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Gallery, Image } from '@clowdy/icons/14';
import { DEFAULT_IMAGE_GENERATION, type ImageGenerationChoice } from '@clowdy/protocol';
import { useState } from 'react';

import { displayError } from '../../../shared/i18nDaemon';
import { useRootStore } from '../../../stores';
import { daemonCommand, daemonRefreshAgents, useTargetTransport } from '../../../stores/daemonScope';
import { isUsableProvider } from './providerView';

import type { AgentInfo } from '@clowdy/protocol';

const AUTOMATIC = '$automatic';
const OFF = '$off';
const NONE = '$none';

/** Why the chosen provider cannot generate an image now, in the words of a line under the row; `undefined` when it can. */
function problemOf(agent: AgentInfo): string | undefined {
    if (!agent.enabled) return m.desktop_settings_chat_name_agent_off({ provider: agent.name });
    if (agent.status !== 'ready') return m.desktop_settings_chat_name_agent_missing({ provider: agent.name });
    if (agent.signIn?.status !== 'signed-in')
        return m.desktop_settings_chat_name_agent_signed_out({ provider: agent.name });

    return undefined;
}

/**
 * Who generates images for agents that have no image tool of their own (`agents.setImageGeneration`): Automatic (first ready, signed-in provider),
 * one capable provider, or Off, plus an optional Fallback provider when not Off. Not rendered on a device whose daemon has no `AgentInfo.imageGeneration`.
 */
export function ImageGenerationRows({ agents, isDisabled }: { agents: readonly AgentInfo[]; isDisabled?: boolean }) {
    const root = useRootStore();
    const transport = useTargetTransport();
    const [saving, setSaving] = useState(false);
    const capable = agents.filter(agent => agent.imageGeneration !== undefined);

    if (capable.length === 0) return null;

    const choice: ImageGenerationChoice = capable[0]?.imageGeneration?.choice ?? DEFAULT_IMAGE_GENERATION;
    const usableCapable = capable.filter(isUsableProvider);

    const providerOptions = [
        { id: AUTOMATIC, label: m.desktop_settings_image_automatic() },
        ...usableCapable.map(agent => ({ id: agent.id, label: agent.name })),
        { id: OFF, label: m.desktop_settings_image_off() },
    ];

    const selectedProvider =
        choice.mode === 'provider'
            ? (capable.find(agent => agent.id === choice.provider) ??
              agents.find(agent => agent.id === choice.provider))
            : undefined;
    const providerSelectedKey =
        choice.mode === 'automatic'
            ? AUTOMATIC
            : choice.mode === 'off'
              ? OFF
              : selectedProvider?.imageGeneration && isUsableProvider(selectedProvider)
                ? selectedProvider.id
                : null;
    const providerPlaceholder =
        choice.mode === 'provider'
            ? m.desktop_name_unavailable({ name: selectedProvider?.name ?? choice.provider })
            : undefined;
    const providerProblem =
        choice.mode === 'provider'
            ? selectedProvider
                ? problemOf(selectedProvider)
                : m.desktop_settings_chat_name_agent_missing({ provider: choice.provider })
            : undefined;

    const fallbackId = choice.mode === 'off' ? null : choice.fallback;
    const selectedFallback = fallbackId
        ? (capable.find(agent => agent.id === fallbackId) ?? agents.find(agent => agent.id === fallbackId))
        : undefined;
    const fallbackOptions = [
        { id: NONE, label: m.desktop_settings_copy_none() },
        ...usableCapable
            .filter(agent => choice.mode !== 'provider' || agent.id !== choice.provider)
            .map(agent => ({ id: agent.id, label: agent.name })),
    ];
    const fallbackSelectedKey = !fallbackId
        ? NONE
        : selectedFallback?.imageGeneration &&
            isUsableProvider(selectedFallback) &&
            (choice.mode !== 'provider' || selectedFallback.id !== choice.provider)
          ? selectedFallback.id
          : null;
    const fallbackPlaceholder = fallbackId
        ? m.desktop_name_unavailable({ name: selectedFallback?.name ?? fallbackId })
        : undefined;
    const fallbackProblem = fallbackId
        ? selectedFallback
            ? problemOf(selectedFallback)
            : m.desktop_settings_chat_name_agent_missing({ provider: fallbackId })
        : undefined;

    async function choose(next: ImageGenerationChoice) {
        setSaving(true);

        const result = await daemonCommand(root, transport, { type: 'agents.setImageGeneration', choice: next });

        if (result.ok) await daemonRefreshAgents(root, transport);
        else toast.error({ message: displayError(result.error) });

        setSaving(false);
    }

    function onSelectProvider(key: unknown) {
        if (typeof key !== 'string') return;
        // A fallback this device no longer has would be refused with the new choice.
        const keptFallback = selectedFallback?.imageGeneration ? selectedFallback.id : null;
        if (key === AUTOMATIC) {
            void choose({ mode: 'automatic', fallback: keptFallback });
            return;
        }
        if (key === OFF) {
            void choose({ mode: 'off' });
            return;
        }
        if (!usableCapable.some(agent => agent.id === key)) return;
        void choose({
            mode: 'provider',
            provider: key,
            fallback: keptFallback === key ? null : keptFallback,
        });
    }

    function onSelectFallback(key: unknown) {
        if (choice.mode === 'off' || typeof key !== 'string') return;
        if (key === NONE) {
            void choose({ ...choice, fallback: null });
            return;
        }
        if (!fallbackOptions.some(option => option.id === key)) return;
        void choose({ ...choice, fallback: key });
    }

    return (
        <>
            <SettingsLayout.Row
                searchId="chat.image-provider"
                icon={<Image size={16} />}
                title={m.desktop_settings_image_provider()}
                description={m.desktop_settings_image_provider_description()}
                footer={
                    providerProblem && (
                        <Text as="p" variant="sm" color="secondary">
                            {selectedFallback && !fallbackProblem
                                ? m.desktop_settings_image_provider_uses_fallback({
                                      problem: providerProblem,
                                      fallback: selectedFallback.name,
                                  })
                                : m.desktop_settings_image_provider_unavailable({ problem: providerProblem })}
                        </Text>
                    )
                }
            >
                <Select
                    aria-label={m.desktop_settings_image_provider()}
                    aria-busy={saving || undefined}
                    size="sm"
                    isDisabled={saving || isDisabled}
                    items={providerOptions}
                    selectedKey={providerSelectedKey}
                    placeholder={providerPlaceholder}
                    onSelectionChange={onSelectProvider}
                >
                    {option => <ListBoxItem id={option.id} text={option.label} />}
                </Select>
            </SettingsLayout.Row>

            {choice.mode !== 'off' && (
                <SettingsLayout.Row
                    searchId="chat.image-fallback"
                    icon={<Gallery size={16} />}
                    title={m.desktop_settings_image_fallback()}
                    description={m.desktop_settings_image_fallback_description()}
                    footer={
                        fallbackProblem && (
                            <Text as="p" variant="sm" color="secondary">
                                {m.desktop_settings_image_fallback_unavailable({ problem: fallbackProblem })}
                            </Text>
                        )
                    }
                >
                    <Select
                        aria-label={m.desktop_settings_image_fallback()}
                        aria-busy={saving || undefined}
                        size="sm"
                        isDisabled={saving || isDisabled}
                        items={fallbackOptions}
                        selectedKey={fallbackSelectedKey}
                        placeholder={fallbackPlaceholder}
                        onSelectionChange={onSelectFallback}
                    >
                        {option => <ListBoxItem id={option.id} text={option.label} />}
                    </Select>
                </SettingsLayout.Row>
            )}
        </>
    );
}
