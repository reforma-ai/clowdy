import type { IntegrationCheck, IntegrationDescription, IntegrationFound } from '@clowdy/protocol';

/**
 * One service behind the contract. A module has no state and no storage: Cloud keeps the connection encrypted, counts and bounds the requests, accepts each event once,
 * decides what starts, and gives the module what it needs for one call. `.clowdy/work/automations/integrations.md` says how real services fill each part.
 */
export interface IntegrationModule {
    /** Connection fields, events and their conditions, for the forms and the validator. Plain data. */
    description: IntegrationDescription;

    /* Connection */

    /**
     * Proves that the administrator controls the account, sets up what the service needs to send events to `address`, and answers what to keep. Absent where the proof is a
     * walk through the service (`signIn`).
     */
    connect?(setup: IntegrationSetup, context: IntegrationContext): Promise<IntegrationAccount>;
    /** The walk through the service and back that proves whose an account is. It is there in place of `connect`, and always with `shared`. */
    signIn?: IntegrationSignIn;
    /** Whether the connection still works, asked when an administrator wants to know. `account` is the name that the account has now, since it can be renamed. */
    check(
        connection: ConnectedIntegration,
        context: IntegrationContext
    ): Promise<IntegrationCheck & { account?: string }>;
    /** Takes back what `connect` set up in the service. Cloud has forgotten the connection by then. */
    disconnect?(connection: ConnectedIntegration, context: IntegrationContext): Promise<void>;

    /* Events */

    /** One address for the events of every connection. It is there in place of `verify`. */
    shared?: IntegrationShared;
    /** Whether the service itself sent this, from its signature over the body as it came. Nothing of the body may be read before. */
    verify?(request: IntegrationRequest, connection: ConnectedIntegration): boolean | Promise<boolean>;
    /** Reads a verified event. Here the conditions get their values and the event its subject. */
    read(request: IntegrationRequest, connection: ConnectedIntegration): IntegrationReading;

    /** Events that start nothing and only go to the chat that made the subject (`IntegrationEvent.on`), such as checks that failed. They are not in the description. */
    reports?: readonly string[];

    /** Whether the repository at this address belongs to the account of a connection (`IntegrationAccount.name`). Asked only for a trigger that follows the folder. */
    hasRepository?(address: string, account: string): boolean;

    /* Conditions */

    /** Finds people (`people`) or the values of a condition with `values: 'find'` (`<trigger>.<condition>`) by a part of their name. Without it there are none to find. */
    find?(
        what: string,
        text: string,
        connection: ConnectedIntegration,
        context: IntegrationContext
    ): Promise<IntegrationFound[]>;

    /* People */

    /** Whether the person is on the team where the subject is. It throws when the service does not say, and then the start fails with a reason that people see. */
    isOnTeam(
        person: IntegrationFound,
        subject: IntegrationSubject,
        connection: ConnectedIntegration,
        context: IntegrationContext
    ): Promise<boolean>;

    /* Code */

    /** The code that the subject is about now, such as the newest commit of a pull request. Nothing when it has none. Asked just before a run starts. */
    checkout?(
        subject: IntegrationSubject,
        connection: ConnectedIntegration,
        context: IntegrationContext
    ): Promise<IntegrationCheckout | undefined>;

    /* Replies */

    /** Posts the words of an agent to the subject, as text that mentions and commands nobody. Answers the address of what was posted. */
    reply(
        text: string,
        subject: IntegrationSubject,
        connection: ConnectedIntegration,
        context: IntegrationContext
    ): Promise<{ url?: string }>;
}

export interface IntegrationCheckout {
    /** Where the repository of the event has it, also when it comes from a fork. */
    ref: string;
    commit: string;
    /** The branch it is meant for. */
    base: string;
    /** The branch of the same repository that it is on, where a push adds to it. Absent when there is none to push to any more. */
    branch?: string;
    /** That branch is the default one of the repository. */
    isDefault?: true;
    /** It comes from a repository where others decide who may write. */
    isForeign?: true;
    openedAt: number;
}

/** What Cloud lends to a call that reaches the service. */
export interface IntegrationContext {
    fetch: typeof fetch;
    /** Ends the call when it takes too long. */
    signal: AbortSignal;
}

export interface IntegrationSetup {
    /** What the administrator gave, by the fields of the description. */
    fields: Record<string, string>;
    /** The public address for the events of this connection. */
    address: string;
}

/** A sign-in at the service. Cloud makes the one-time words of it, keeps them and checks that whoever returns is the one who began. */
export interface IntegrationSignIn {
    /** Where the service asks the person. `challenge` is that of PKCE, S256. */
    address(begin: { state: string; challenge: string; returnTo: string }): string;
    /** The accounts that this person controls, each with its `key`, and nothing that they only have access to. What the service gave for asking is given back before this ends. */
    accounts(
        back: { code: string; verifier: string; returnTo: string },
        context: IntegrationContext
    ): Promise<(IntegrationAccount & { key: string })[]>;
    /** Where a person adds the account when there is none yet. */
    addAddress: string;
}

/** Events of every connection that come to one address, signed with one secret. */
export interface IntegrationShared {
    /** Whether it has a signature at all. Without one the body is not even taken. */
    isSigned(headers: Headers): boolean;
    /** As `verify` of a module, before anybody knows whose event it is. */
    verify(request: IntegrationRequest): boolean | Promise<boolean>;
    /** The `key` of the account that a verified event is for. Nothing when it is for none, as when the service tries the address. */
    accountOf(request: IntegrationRequest): string | undefined;
}

export interface IntegrationAccount {
    /** The same for ever, for an account whose events come to the shared address. One Organization at a time can have it. */
    key?: string;
    /** Whose it is, for people: the workspace, the organization, the project. */
    name: string;
    /** Everything a later call needs: tokens, the secret of the signature, IDs. All of it is kept encrypted. */
    values: Record<string, string>;
}

export interface ConnectedIntegration {
    id: string;
    values: Record<string, string>;
}

/** A request of the service as it came. */
export interface IntegrationRequest {
    headers: Headers;
    body: Uint8Array;
}

export type IntegrationReading =
    /** Nothing that starts anything. */
    | { kind: 'ignore' }
    /** The service wants these words back as plain text, as when it makes sure of the address. */
    | { kind: 'answer'; body: string }
    | { kind: 'event'; event: IntegrationEvent };

/** What an event is about, such as a pull request or a thread. */
export interface IntegrationSubject {
    /** The same for everything about this one. It is unique in the connection. */
    id: string;
    title: string;
    url?: string;
    /** Where it is, in the words of the module: kept with the run and given back to `isOnTeam` and `reply`. Nobody else reads it, and it is no place for a secret. */
    place?: Record<string, string>;
}

export interface IntegrationEvent {
    /** The ID of the delivery: the same when the service sends it again. */
    id: string;
    /** When it happened, from a part that the signature covers. */
    at: number;
    /** The `id` of a trigger of the description, or one of the `reports`. */
    on: string;
    subject: IntegrationSubject;
    /** The address of the repository it happened in, for a trigger that follows the folder of the automation. */
    repository?: string;
    /** What the conditions look at now, by field: the words or the IDs of what it has. */
    facts: Record<string, string[]>;
    /** The same before this event, when it is a change. It starts only what begins to fit. */
    before?: Record<string, string[]>;
    /** Who did it. Absent when the service does not say: then an automation for anyone starts, and the start of every other fails with a reason that people see. */
    by?: IntegrationActor;
    /** What the person wrote. It is data for an agent and nothing else. */
    text?: string;
    /** The commit that a report is about. One that is not the newest any more is no news. */
    commit?: string;
}

export interface IntegrationActor extends IntegrationFound {
    /** The account of the connection itself. What it writes starts nothing. What it made does, as the work of the run behind it (`isAuthor`). */
    isOwn?: true;
    /** The subject is theirs, and the event is about it and not about what they wrote, whoever caused it. */
    isAuthor?: true;
    /** They opened the subject, and did not write about one that was there. A run may have done it for them. */
    opened?: true;
}

/** A failure in words that an administrator may read. Every other error becomes a general sentence. */
export class IntegrationError extends Error {}
