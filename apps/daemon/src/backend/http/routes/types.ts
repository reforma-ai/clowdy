import type { BackendPrincipal } from '@clowdy/protocol';
import type { BackendAuth } from '../../auth';
import type { BackendAutomationDevices } from '../../automationDevices';
import type { BackendAutomationStore } from '../../automations/automations';
import type { AutomationReplies } from '../../automations/replies';
import type { BackendAutomationRunner } from '../../automations/runner';
import type { BackendAutomationRuns } from '../../automations/runs';
import type { BackendAutomationWaiting } from '../../automations/waiting';
import type { BackendClientTrust } from '../../clientTrust';
import type { BackendTransaction } from '../../database';
import type { BackendGitHub, TeamGitHubIssuer } from '../../github';
import type { BackendIdempotency } from '../../idempotency';
import type { BackendIntegrations } from '../../integrations/connections';
import type { BackendInvitations } from '../../invitations';
import type { BackendMachines } from '../../machines';
import type { BackendMailer } from '../../mail';
import type { BackendMcpService } from '../../mcp';
import type { BackendMemory } from '../../memory';
import type { BackendProfiles } from '../../profiles';
import type { BackendPublicAccounts } from '../../publicAccounts';
import type { BackendPublicAuthConfig } from '../../publicAuthConfig';
import type { BackendPush } from '../../push/service';
import type { BackendSettingsService } from '../../settings';
import type { BackendSocialAuth } from '../../social';
import type { BackendStore } from '../../store';
import type { BackendTaskRetention } from '../../taskRetention';
import type { BackendExecution, BackendTasks } from '../../tasks';
import type { BackendDaemonTunnel } from '../../workspace/tunnel';
import type { BackendAccountLimits } from '../accountLimits';
import type { BackendAuthRateLimiter } from '../rateLimit';
import type { JsonObject } from '../validation';
import type { WorkerHub } from '../workerHub';

export interface RouteContext {
    tx: BackendTransaction;
    token: string;
    actor: BackendPrincipal;
    credentialId: string | null;
    machines: BackendMachines;
    params: string[];
    body: JsonObject;
    query: URLSearchParams;
    execution: BackendExecution;
    idempotencyKey?: string;
    /** Where people reach this Cloud: the public address when it has one, otherwise that of the request. */
    origin: string;
}

export type RouteHandler = (context: RouteContext) => unknown;

export type RouteEntry = [method: string, pattern: RegExp, route: RouteHandler, scope?: 'write'];

export class AfterBackendCommit {
    constructor(readonly run: () => unknown | Promise<unknown>) {}
}

export interface BackendRouteServices {
    store: BackendStore;
    auth: BackendAuth;
    limiter: BackendAuthRateLimiter;
    accountLimits: BackendAccountLimits;
    publicAccounts?: BackendPublicAccounts;
    publicAuth?: { config: BackendPublicAuthConfig; mailer?: BackendMailer };
    social?: BackendSocialAuth;
    github: BackendGitHub;
    githubIssuer?: TeamGitHubIssuer;
    githubFetch?: typeof fetch;
    idempotency: BackendIdempotency;
    invitations: BackendInvitations;
    profiles: BackendProfiles;
    clientTrust: BackendClientTrust;
    tasks: BackendTasks;
    retention: BackendTaskRetention;
    settings: BackendSettingsService;
    memory: BackendMemory;
    mcp: BackendMcpService;
    tunnel: BackendDaemonTunnel;
    automationDevices: BackendAutomationDevices;
    automationStore: BackendAutomationStore;
    automationRuns: BackendAutomationRuns;
    automationWaiting: BackendAutomationWaiting;
    automationRunner: BackendAutomationRunner;
    automationReplies: AutomationReplies;
    integrations: BackendIntegrations;
    hub: WorkerHub;
    push: BackendPush;
    withEnsureLock: <T>(key: string, work: () => Promise<T>) => Promise<T>;
}
