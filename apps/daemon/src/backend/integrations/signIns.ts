import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';

import { digest } from '../crypto';
import { BackendError } from '../errors';
import { parseJson } from '../http/validation';

import type { IntegrationAccount, IntegrationModule, IntegrationSignIn } from '@clowdy/integrations';
import type {
    BackendPrincipal,
    IntegrationSignInAccounts,
    IntegrationSignInPage,
    IntegrationSignInProblem,
} from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { JsonObject } from '../http/validation';
import type { BackendIntegrations } from './connections';

/** A walk through the service may take this long: its own sign-in, a second factor, a choice. */
export const SIGN_IN_LIFETIME_MS = 10 * 60_000;
/** Walks of one browser session at a time. The oldest gives way, so nobody can fill the memory of all. */
const MAX_OF_SESSION = 5;
const MAX_WALKS = 10_000;

interface Walk {
    service: string;
    teamId: string;
    userId: string;
    sessionId: string;
    verifier: string;
    expiresAt: number;
    /** What the service said is theirs. Nothing else can be connected by this walk. */
    accounts?: (IntegrationAccount & { key: string })[];
}

/** The signed-in browser that asks. Its session and the token of its page are checked before. */
export interface SignInCaller {
    actor: Extract<BackendPrincipal, { kind: 'client' }>;
    sessionId: string;
    origin: string;
    /** Each checks the session again. */
    write: <T>(work: (tx: BackendTransaction) => Promise<T>) => Promise<T>;
}

const word$ = z.string().min(1).max(200);
const beginSchema = z.strictObject({ service: word$, organization: word$ });
const finishSchema = z.strictObject({ state: word$, code: z.string().min(1).max(2048) });
const chooseSchema = z.strictObject({ state: word$, account: word$ });
const secret = () => randomBytes(32).toString('base64url');
const EXPIRED: IntegrationSignInProblem = { problem: 'expired' };

/**
 * Connects the services that prove an account by a sign-in there (`IntegrationModule.signIn`), from a page of Cloud in the browser. A walk belongs to the session that began it, so a
 * link of somebody else ends in nothing. It lives in memory: after a restart the person begins again.
 */
export class IntegrationSignIns {
    private readonly walks = new Map<string, Walk>();

    constructor(
        private readonly integrations: BackendIntegrations,
        private readonly now: () => number = Date.now
    ) {}

    /** `GET /auth/connect`: what the page is about, for an administrator. */
    async describe({ actor, write }: SignInCaller, query: URLSearchParams): Promise<IntegrationSignInPage> {
        const { service, organization } = parseJson(Object.fromEntries(query), beginSchema);
        const { module, signIn } = this.module(service);
        const { name } = await write(tx => this.integrations.organizationToConnect(tx, actor, organization));
        return { service: module.description.name, organization: name, addAddress: signIn.addAddress };
    }

    async post(path: string, body: JsonObject, caller: SignInCaller): Promise<unknown> {
        if (path === '/auth/connect/begin') return this.begin(caller, parseJson(body, beginSchema));
        if (path === '/auth/connect/finish') return this.finish(caller, parseJson(body, finishSchema));
        if (path === '/auth/connect/choose') return this.choose(caller, parseJson(body, chooseSchema));
        throw new BackendError('not_found');
    }

    private async begin(
        { actor, sessionId, origin, write }: SignInCaller,
        { service, organization }: z.infer<typeof beginSchema>
    ): Promise<{ url: string }> {
        const { signIn } = this.module(service);
        await write(tx => this.integrations.organizationToConnect(tx, actor, organization));
        const verifier = secret();
        const state = this.keep({
            service,
            teamId: organization,
            userId: actor.userId,
            sessionId,
            verifier,
            expiresAt: this.now() + SIGN_IN_LIFETIME_MS,
        });
        const challenge = createHash('sha256').update(verifier).digest('base64url');
        return { url: signIn.address({ state, challenge, returnTo: returnTo(origin, service) }) };
    }

    /** The service sent the browser back. Its code is used once, whatever happens next. */
    private async finish(
        caller: SignInCaller,
        { state, code }: z.infer<typeof finishSchema>
    ): Promise<IntegrationSignInAccounts | IntegrationSignInProblem> {
        const { actor, origin, write } = caller;
        const walk = this.walkOf(caller, state);
        if (!walk || walk.accounts) return EXPIRED;
        this.walks.delete(digest(state));
        await write(tx => this.integrations.organizationToConnect(tx, actor, walk.teamId));
        const { module, signIn } = this.module(walk.service);
        let accounts: Walk['accounts'];
        try {
            accounts = await this.integrations.call(context =>
                signIn.accounts({ code, verifier: walk.verifier, returnTo: returnTo(origin, walk.service) }, context)
            );
        } catch (error) {
            this.integrations.wordsOf(error, [code, walk.verifier]);
            return { problem: 'refused' };
        }
        const { organization, owners } = await write(async tx => ({
            organization: await this.integrations.organizationToConnect(tx, actor, walk.teamId),
            owners: await Promise.all(accounts.map(({ key }) => this.integrations.ownerOf(tx, walk.service, key))),
        }));
        return {
            service: module.description.name,
            organization: organization.name,
            addAddress: signIn.addAddress,
            state: this.keep({ ...walk, accounts }),
            accounts: accounts.map(({ key, name }, index) => {
                const { teamId, isConnected } = owners[index]!;
                const isElsewhere = teamId !== undefined && teamId !== walk.teamId;
                return { key, name, ...(isElsewhere ? { taken: 'elsewhere' } : isConnected && { taken: 'here' }) };
            }),
        };
    }

    private async choose(
        caller: SignInCaller,
        { state, account: key }: z.infer<typeof chooseSchema>
    ): Promise<{ name: string } | IntegrationSignInProblem> {
        const walk = this.walkOf(caller, state);
        const account = walk?.accounts?.find(each => each.key === key);
        if (!walk || !account) return EXPIRED;
        const connected = await caller.write(tx =>
            this.integrations.connectAccount(tx, caller.actor, walk.teamId, walk.service, account)
        );
        if (!connected) return { problem: 'taken' };
        this.walks.delete(digest(state));
        return { name: connected.name };
    }

    private module(service: string): { module: IntegrationModule; signIn: IntegrationSignIn } {
        const module = this.integrations.modules.get(service);
        if (!module?.signIn) throw new BackendError('not_found');
        return { module, signIn: module.signIn };
    }

    private keep(walk: Walk): string {
        const now = this.now();
        for (const [key, { expiresAt }] of this.walks) if (expiresAt <= now) this.walks.delete(key);
        const own = [...this.walks].filter(([, { sessionId }]) => sessionId === walk.sessionId);
        for (const [key] of own.slice(0, Math.max(0, own.length - MAX_OF_SESSION + 1))) this.walks.delete(key);
        if (this.walks.size >= MAX_WALKS) throw new BackendError('rate_limited');
        const state = secret();
        this.walks.set(digest(state), walk);
        return state;
    }

    private walkOf({ actor, sessionId }: SignInCaller, state: string): Walk | undefined {
        const walk = this.walks.get(digest(state));
        const isTheirs = walk?.sessionId === sessionId && walk.userId === actor.userId && walk.expiresAt > this.now();
        return isTheirs ? walk : undefined;
    }
}

/** The page of Cloud that the service sends the browser back to. It is written down in the settings of the app there. */
const returnTo = (origin: string, service: string) => `${origin}/connect/${service}/callback`;
