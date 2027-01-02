import { z } from 'zod';

export const AGENT_ISOLATION_NETWORKS = ['clowdy', 'local-models', 'device'] as const;

const grantPathSchema = z
    .string()
    .max(4096)
    .refine(path => path.startsWith('/') && !path.includes('\0') && !path.split('/').includes('..'), {
        message: 'Use an absolute Linux path without parent directory segments',
    })
    .transform(
        path =>
            `/${path
                .split('/')
                .filter(part => part && part !== '.')
                .join('/')}`
    )
    .refine(path => path !== '/', { message: 'The root directory cannot be granted' });

export const agentIsolationPolicySchema = z.strictObject({
    enabled: z.boolean(),
    paths: z
        .array(z.strictObject({ path: grantPathSchema, access: z.enum(['read', 'write']) }))
        .max(32)
        .refine(paths => new Set(paths.map(({ path }) => path)).size === paths.length, {
            message: 'Grant each path once',
        }),
    network: z.enum(AGENT_ISOLATION_NETWORKS),
    modelPorts: z
        .array(z.number().int().min(1024).max(65535))
        .max(32)
        .refine(ports => new Set(ports).size === ports.length, { message: 'Grant each model port once' }),
});

export type AgentIsolationPolicy = z.infer<typeof agentIsolationPolicySchema>;
export type AgentIsolationSupport =
    | { available: true }
    | {
          available: false;
          reason: string;
          reasonCode?: 'linux-required' | 'bubblewrap-missing' | 'bubblewrap-version' | 'bubblewrap-unavailable';
      };

export interface AgentIsolationSettings {
    policy: AgentIsolationPolicy;
    support: AgentIsolationSupport;
}

export const DEFAULT_AGENT_ISOLATION_POLICY: AgentIsolationPolicy = {
    enabled: false,
    paths: [],
    network: 'clowdy',
    modelPorts: [],
};
