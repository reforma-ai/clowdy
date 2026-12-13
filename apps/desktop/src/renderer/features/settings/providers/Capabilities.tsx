import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { COMMIT_MESSAGE_SETTING_ID } from '@clowdy/protocol';
import { useEffect } from 'react';

import { useRootStore } from '../../../stores';
import styles from './Capabilities.module.css';

import type { AgentInfo } from '@clowdy/protocol';

/** Read capabilities when the card becomes available, using the daemon's cached result. */
export function Capabilities({ agent, canRead }: { agent: AgentInfo; canRead: boolean }) {
    const list = useRootStore().models.of(agent.id);
    const identity = JSON.stringify([
        agent.path,
        agent.version,
        agent.customCommand,
        agent.overrides?.env,
        agent.signIn?.status,
        agent.signIn?.account,
        agent.signInSession?.step === 'done' ? agent.signInSession.startedAt : undefined,
    ]);

    useEffect(() => {
        if (canRead) void list.checkCapabilities(agent.custom);
    }, [list, agent.custom, canRead, identity]);

    const result = canRead && list.status === 'ready' ? list.models : undefined;
    const capabilities: string[] = [];
    if (result?.state === 'ok') {
        capabilities.push(`${result.models.length} ${result.models.length === 1 ? 'model' : 'models'}`);
        if (result.models.some(model => (model.efforts?.length ?? 0) > 0)) capabilities.push('Reasoning options');
        if (result.models.some(model => model.supportsFast)) capabilities.push('Fast mode');
    }
    if (result?.capabilities?.images) capabilities.push('Images');
    if (result?.capabilities?.loadSession) capabilities.push('Load sessions');
    if (agent.canCompact) capabilities.push('Compact context');
    if (agent.chatTitles) capabilities.push('Chat titles');
    if (agent.settings?.some(setting => setting.id === COMMIT_MESSAGE_SETTING_ID)) capabilities.push('Commit messages');

    if (canRead && list.status === 'loading' && !result) capabilities.unshift('Checking capabilities…');
    else if (canRead && list.status === 'failed') capabilities.unshift('Model check failed');
    else if (result && result.state !== 'ok')
        capabilities.unshift(agent.custom && result.detail ? result.detail : 'Model list unavailable');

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
