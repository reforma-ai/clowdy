/**
 * How a service such as a Git host or a messenger is described to people and to the validator of automations. It is plain data that each module of `@clowdy/integrations`
 * brings with it: Cloud checks documents with it, and the app draws its forms from the same words. Nothing here or in the automations names a service.
 */

/** Words of a module for people, in every language of the app. */
export type IntegrationText = Record<'en' | 'es' | 'ru', string>;

/** Something an administrator gives to connect the service. */
export interface IntegrationField {
    id: string;
    label: IntegrationText;
    hint?: IntegrationText;
    /** Typed hidden. Every field is kept encrypted and is never given out again, with or without this. */
    secret?: true;
    optional?: true;
}

/** A field that a trigger can filter by. Any value of a field is enough, and every field that has values must fit. */
export interface IntegrationCondition {
    id: string;
    label: IntegrationText;
    /**
     * `text`: any words, compared as they are. `find`: things of the service such as channels, found by name through the connection and kept as
     * `{ id, name }`, so a rename there changes nothing.
     */
    values: 'text' | 'find';
    /** The trigger makes no sense without it, such as the channel for every message in a channel. */
    required?: true;
}

/** A kind of event that can start an automation. */
export interface IntegrationTrigger {
    id: string;
    label: IntegrationText;
    /** What a person who adds it has to know. */
    hint?: IntegrationText;
    /** Starts an automation once for each subject, such as a review that is not repeated for every new commit. */
    once?: true;
    conditions: IntegrationCondition[];
    /** It hears only of the repository of the automation's folder. */
    repository?: true;
    /** Words for an agent. They go to the chat that made the subject or is at work on it, and start something only when there is none. */
    message?: true;
    /** What people write in the service to cause it, such as the name of the agent, to show and to copy. */
    write?: string;
}

export interface IntegrationDescription {
    /** The word Cloud keeps with a connection. It never changes. */
    id: string;
    /** The name of the service, which is not translated. */
    name: string;
    fields: IntegrationField[];
    /** It is connected on a page of Cloud in the browser, by a walk through the service, and has no fields. */
    signIn?: true;
    triggers: IntegrationTrigger[];
}

/** A thing or a person of a service. It is known by the ID, and the name is what it was called when it was chosen. */
export interface IntegrationFound {
    id: string;
    name: string;
}

/** One value of a condition: a word, or something found in the service. */
export type IntegrationValue = string | IntegrationFound;

/** The word a value is compared by. */
export const integrationValueId = (value: IntegrationValue): string => (typeof value === 'string' ? value : value.id);

/**
 * Who can start an automation by an event: the team as the service knows it (who may push to the repository, full members of the workspace), chosen people, or anyone.
 * `anyone` lets the text and the code of strangers reach an agent with full access to the device, so every form that offers it says so.
 */
export type AutomationWhoCanStart = 'team' | 'anyone' | { people: IntegrationFound[] };

/** Connections one Organization can have. */
export const MAX_INTEGRATION_CONNECTIONS = 50;
/** The longest event Cloud reads. */
export const MAX_INTEGRATION_EVENT_BYTES = 1024 * 1024;
/** An event that happened longer ago is refused, whatever its signature. */
export const MAX_INTEGRATION_EVENT_AGE_MS = 60 * 60_000;
/** Genuine events one connection may bring in a minute. */
export const MAX_INTEGRATION_EVENTS_PER_MINUTE = 300;
/** The longest reply of an agent. */
export const MAX_INTEGRATION_REPLY_TEXT = 20_000;

/** A service an Organization has connected. Nothing that was given to connect it is here. */
export interface IntegrationConnection {
    id: string;
    /** The `id` of its `IntegrationDescription`. It can be one that this Cloud is built without: then it only can be disconnected. */
    service: string;
    /** Unique in the Organization, without regard to case. Documents name it. */
    name: string;
    /** Whose it is in the service, such as the workspace. For administrators. */
    account?: string;
    /** Where the service sends its events, when this connection has an address of its own. For administrators. */
    address?: string;
    /** When the last genuine event came. For administrators. */
    lastEventAt?: number;
    createdAt: number;
}

export interface IntegrationsList {
    /** The services this Cloud is built with. None: the app shows nothing about integrations. */
    services: IntegrationDescription[];
    connections: IntegrationConnection[];
    /** Where an administrator connects a service with `signIn`, in the browser, by the ID of the service. */
    connectAt?: Record<string, string>;
}

/* The page that connects a service with `signIn`. It talks to Cloud with the session of the browser: `GET /auth/connect`, and `begin`, `finish` and `choose` below it. */

export interface IntegrationSignInPage {
    /** The name of the service. */
    service: string;
    /** The name of the Organization it is connected to. */
    organization: string;
    /** Where the app of Cloud is added to an account there. */
    addAddress: string;
}

export interface IntegrationSignInAccounts extends IntegrationSignInPage {
    /** For `choose`. */
    state: string;
    /** The accounts this person controls. `taken`: it is connected already, here or to an Organization that is not named. */
    accounts: { key: string; name: string; taken?: 'here' | 'elsewhere' }[];
}

/** `expired`: the walk is over or belongs to another browser. `refused`: the service did not confirm it. `taken`: somebody connected the account meanwhile. */
export interface IntegrationSignInProblem {
    problem: 'expired' | 'refused' | 'taken';
}

/** Whether a connection works. `message` is for the administrator, and `words` is the same in their language where the module has it. */
export type IntegrationCheck = { ok: true } | { ok: false; message: string; words?: IntegrationText };

/**
 * - *Member*: everyone in the Organization, in person.
 * - *Admin*: an administrator in person, never an agent or a device.
 */
export interface IntegrationRoutes {
    /** Member. */
    'GET /v1/organizations/:organization/integrations': { response: IntegrationsList };
    /** Admin. Asks the service first, and keeps nothing when it refuses. `name` is the account's own name when it is left out. */
    'POST /v1/organizations/:organization/integrations': {
        body: { service: string; name?: string; fields: Record<string, string> };
        response: IntegrationConnection;
    };
    /** Admin. */
    'POST /v1/organizations/:organization/integrations/:connection/check': { response: IntegrationCheck };
    /** Admin. Finds people (`for=people`) or the values of a condition (`for=<trigger>.<condition>`) by a part of their name. */
    'GET /v1/organizations/:organization/integrations/:connection/find': {
        query: { for: string; text: string };
        response: { found: IntegrationFound[] };
    };
    /** Admin. Its events stop at once. `told: false`: the service could not be told, so what was set up there is to be removed by hand. */
    'DELETE /v1/organizations/:organization/integrations/:connection': { response: { id: string; told: boolean } };
    /** The service, without a credential of Cloud: its signature is the proof. An unknown connection and a wrong signature get the same answer. */
    'POST /v1/integrations/:connection/events': { response: { ok: true } };
    /** The agent of a run, on the device of the run. Posts where the run came from, and nowhere else. */
    'POST /v1/spaces/:space/automation-runs/:run/reply': {
        body: { text: string };
        response: { to: string; url?: string };
    };
}
