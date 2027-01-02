import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
    agentIsolationPolicySchema,
    DEFAULT_AGENT_ISOLATION_POLICY,
    MAX_BACKEND_WORKSPACE_JSON_BYTES,
} from '@clowdy/protocol';

import { unavailable } from '../errors';

import type { AgentIsolationPolicy, AgentIsolationSettings, AgentIsolationSupport } from '@clowdy/protocol';

/** The device owner's policy. An unreadable policy stops isolated launches instead of silently restoring host access. */
export class AgentIsolationService {
    private readonly file: string;
    private policySeen = false;

    constructor(
        dataDir: string,
        private readonly checkSupport: () => AgentIsolationSupport | Promise<AgentIsolationSupport>
    ) {
        this.file = join(dataDir, 'agent-isolation.json');
    }

    get policy(): AgentIsolationPolicy {
        try {
            const fd = openSync(this.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
            this.policySeen = true;
            try {
                const stat = fstatSync(fd);
                if (!stat.isFile() || stat.size > MAX_BACKEND_WORKSPACE_JSON_BYTES) {
                    throw new Error('Invalid policy file');
                }
                return agentIsolationPolicySchema.parse(JSON.parse(readFileSync(fd, 'utf8')));
            } finally {
                closeSync(fd);
            }
        } catch (error) {
            if (!this.policySeen && (error as NodeJS.ErrnoException).code === 'ENOENT') {
                return structuredClone(DEFAULT_AGENT_ISOLATION_POLICY);
            }
            throw unavailable('Could not read the device’s agent isolation policy');
        }
    }

    async settings(): Promise<AgentIsolationSettings> {
        const support = await this.checkSupport();

        return { policy: this.policy, support };
    }

    async setPolicy(policy: AgentIsolationPolicy): Promise<AgentIsolationSettings> {
        const next = agentIsolationPolicySchema.parse(policy);
        const support = await this.checkSupport();
        if (next.enabled && !support.available) throw unavailable(support.reason);

        const temp = `${this.file}.${randomUUID()}.tmp`;
        try {
            writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
            renameSync(temp, this.file);
        } catch {
            rmSync(temp, { force: true });
            throw unavailable('Could not save the device’s agent isolation policy');
        }
        this.policySeen = true;

        return { policy: next, support };
    }
}
