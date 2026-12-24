import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { COMMIT_MESSAGE_SETTING_ID } from '@clowdy/protocol';
import { useEffect, useRef } from 'react';

import { useRootStore } from '../../../stores';
import { daemonModels, useTargetTransport } from '../../../stores/daemonScope';
import styles from './Capabilities.module.css';

import type { AgentInfo } from '@clowdy/protocol';

/** Read capabilities when the card becomes available, using the daemon's cached result. */
export function Capabilities({ agent, canRead }: { agent: AgentInfo; canRead: boolean }) {
    const root = useRootStore();
    const transport = useTargetTransport();
    const list = daemonModels(root, transport).of(agent.id);
    const identity = JSON.stringify([
        agent.path,
        agent.version,
        agent.customCommand,
        agent.overrides?.env,
        agent.signIn?.status,
        agent.signIn?.account,
        agent.signInSession?.step === 'done' ? agent.signInSession.startedAt : undefined,
    ]);
    const prevIdentity = useRef(identity);

    useEffect(() => {
        if (!canRead) return;
        const identityChanged = prevIdentity.current !== identity;
        prevIdentity.current = identity;
        void list.checkCapabilities(agent.custom, {
            background: !identityChanged && list.models?.state === 'ok',
        });
    }, [list, agent.custom, canRead, identity]);

    const result = canRead && (list.status === 'ready' || list.models?.state === 'ok') ? list.models : undefined;
    const capabilities: string[] = [];
    if (result?.state === 'ok') {
        capabilities.push(m.desktop_settings_provider_model_count({ count: result.models.length }));
        if (result.models.some(model => (model.efforts?.length ?? 0) > 0))
            capabilities.push(m.desktop_settings_provider_reasoning());
        if (result.models.some(model => model.supportsFast)) capabilities.push(m.desktop_settings_provider_fast_mode());
    }
    if (result?.capabilities?.images) capabilities.push(m.desktop_settings_provider_images());
    if (result?.capabilities?.loadSession) capabilities.push(m.desktop_settings_provider_load_sessions());
    if (agent.canCompact) capabilities.push(m.desktop_settings_provider_compact_context());
    if (agent.chatTitles) capabilities.push(m.desktop_settings_provider_chat_titles());
    if (agent.settings?.some(setting => setting.id === COMMIT_MESSAGE_SETTING_ID))
        capabilities.push(m.desktop_settings_provider_commit_messages());

    if (canRead && list.status === 'loading' && !result)
        capabilities.unshift(m.desktop_settings_provider_checking_capabilities());
    else if (canRead && list.status === 'failed')
        capabilities.unshift(m.desktop_settings_provider_model_check_failed());
    else if (result && result.state !== 'ok')
        capabilities.unshift(
            agent.custom && result.detail ? result.detail : m.desktop_settings_provider_model_list_unavailable()
        );

    if (!capabilities.length) return null;
    return (
        <div className={styles.summary} aria-label={m.desktop_settings_copy_capabilities()} role="status">
            {capabilities.map(capability => (
                <Text key={capability} variant="xs" color="secondary">
                    {capability}
                </Text>
            ))}
        </div>
    );
}
