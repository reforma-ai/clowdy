import { AgentRegistryError } from '../engine/acp/registry';
import { conflict, invalid, notFound } from '../errors';
import { announceAgentsChanged } from '../providers/announce';
import { SignInError } from '../providers/login';

import type { Handlers, Services } from './context';

/** Runs a change to the agents, turning the registry's refusals into command errors, and tells every project's clients to refetch. */
function change<T>(services: Services, id: string | undefined, apply: () => T): T {
    try {
        const result = apply();

        announceAgentsChanged(services.store);

        return result;
    } catch (error) {
        if (error instanceof AgentRegistryError) {
            throw error.kind === 'not_found'
                ? notFound('Agent', id ?? '')
                : error.kind === 'conflict'
                  ? conflict(error.message)
                  : invalid(error.message);
        }

        throw error;
    }
}

export const agentsHandlers: Pick<
    Handlers,
    | 'agent.add'
    | 'agent.update'
    | 'agent.remove'
    | 'agents.refresh'
    | 'agent.maintain'
    | 'agents.installNode'
    | 'agent.signIn'
    | 'agent.cancelSignIn'
    | 'agent.submitSignInCode'
    | 'agents.setCommitMessageProvider'
    | 'agents.setChatTitleProvider'
    | 'agents.setImageGeneration'
    | 'agents.setPermission'
    | 'agents.setSharedSetting'
> = {
    'agent.add': (services, { id, name, command, args, env }) =>
        change(services, id, () => {
            services.agents.add({ id, name, command, args: args ?? [], ...(env && { env }) });
            services.models.forget(id);

            return { id };
        }),
    'agent.update': (services, { id, enabled, path, env, name, command, args, settings, contextLimit, permission }) =>
        change(services, id, () => {
            services.agents.update(id, {
                enabled,
                path,
                env,
                name,
                command,
                args,
                settings,
                contextLimit,
                permission,
            });
            // Another program, environment or switch can mean another account: read it again. A setting cannot, but it can change the models on offer.
            if (enabled !== undefined || path !== undefined || env !== undefined) {
                services.providers.forget(id);
            }

            if (
                enabled !== undefined ||
                path !== undefined ||
                env !== undefined ||
                settings !== undefined ||
                command !== undefined ||
                args !== undefined
            ) {
                services.models.forget(id);
            }

            return { id };
        }),
    'agent.remove': (services, { id }) =>
        change(services, id, () => {
            services.agents.remove(id);
            services.models.forget(id);

            return { id };
        }),
    'agents.setSharedSetting': (services, { id, enabled }) =>
        change(services, undefined, () => {
            services.agents.setSharedSetting(id, enabled);
            return { id, enabled };
        }),
    'agents.setCommitMessageProvider': (services, { provider }) =>
        change(services, undefined, () => {
            services.agents.setCommitMessageProvider(provider);

            return { provider };
        }),
    'agents.setChatTitleProvider': (services, { provider }) =>
        change(services, undefined, () => {
            services.agents.setChatTitleProvider(provider);

            return { provider };
        }),
    'agents.setImageGeneration': (services, { choice }) =>
        change(services, undefined, () => {
            services.agents.setImageGeneration(choice);

            return { choice };
        }),
    'agents.setPermission': (services, { preset }) =>
        change(services, undefined, () => {
            services.agents.setGlobalPermission(preset);

            return { preset };
        }),
    'agent.maintain': (services, { id, action, mode }) => {
        try {
            services.providers.maintain(id, action, mode);
        } catch (error) {
            throw invalid(error instanceof Error ? error.message : String(error));
        }
        return { id };
    },
    'agents.installNode': () => {
        throw invalid('Install Node.js and npm in the selected environment, then try again');
    },
    'agent.signIn': (services, { id }) => {
        try {
            services.providers.signIn(id);
        } catch (error) {
            if (error instanceof SignInError) {
                throw error.kind === 'conflict' ? conflict(error.message) : invalid(error.message);
            }

            throw error;
        }

        return { id };
    },
    // The code is a secret: the answer is the agent's id and nothing else, and the errors here are the service's own words, which never quote it.
    'agent.submitSignInCode': (services, { id, code }) => {
        try {
            services.providers.submitSignInCode(id, code);
        } catch (error) {
            if (error instanceof SignInError) {
                throw invalid(error.message, undefined, error.messageDescriptor);
            }

            throw error;
        }

        return { id };
    },
    'agent.cancelSignIn': (services, { id }) => {
        services.providers.cancelSignIn(id);

        return { id };
    },
    'agents.refresh': (services, { failedOnly }) =>
        change(services, undefined, () => {
            if (failedOnly) {
                services.providers.refresh({ failedOnly: true });
            } else {
                services.agents.refresh();
                services.providers.refresh();
                services.models.forget();
            }

            return {};
        }),
};
