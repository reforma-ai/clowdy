import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useRef } from 'react';

import { useRootStore } from '../../../stores';
import { daemonModels, useTargetTransport } from '../../../stores/daemonScope';

import type { AgentInfo } from '@clowdy/protocol';

/** Check that the custom command starts and show any problem with it. */
export function CustomAgentCheck({ agent, className }: { agent: AgentInfo; className: string }) {
    const root = useRootStore();
    const transport = useTargetTransport();
    const list = daemonModels(root, transport).of(agent.id);
    const canRead = agent.signIn?.status !== 'signed-out';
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
        void list.checkCapabilities(true, {
            background: !identityChanged && list.models?.state === 'ok',
        });
    }, [list, canRead, identity]);

    if (!canRead) return null;

    const { status, models } = list;
    let message: string | undefined;
    if (status === 'loading' && models?.state !== 'ok') {
        message = m.desktop_settings_provider_checking_capabilities();
    } else if (status === 'failed') {
        message = m.desktop_settings_provider_model_check_failed();
    } else if (status === 'ready' && models && models.state !== 'ok') {
        message = models.detail || m.desktop_settings_provider_model_list_unavailable();
    }

    if (!message) return null;
    return (
        <Text as="div" variant="xs" color="secondary" className={className} role="status">
            {message}
        </Text>
    );
}
