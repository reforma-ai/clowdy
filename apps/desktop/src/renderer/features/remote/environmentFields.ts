import { isValidRemoteHost, isValidRemotePort, isValidRemoteUser } from '../../../shared/remote';

import type { RemoteEnvironment, RemoteEnvironmentInput } from '../../../shared/remote';

/** What the form holds while the person types: every field is text. */
export interface EnvironmentFields {
    name: string;
    host: string;
    user: string;
    port: string;
    identityFile: string;
    dataDir: string;
}

export type EnvironmentErrors = Partial<Record<keyof EnvironmentFields, string>>;

export const EMPTY_FIELDS: EnvironmentFields = {
    name: '',
    host: '',
    user: '',
    port: '',
    identityFile: '',
    dataDir: '',
};

export const NAME_MAX_LENGTH = 60;

/** The form's fields for an environment that is edited, or empty ones for a new one. */
export function fieldsOf(environment?: RemoteEnvironment): EnvironmentFields {
    if (!environment) return EMPTY_FIELDS;

    return {
        name: environment.name,
        host: environment.host,
        user: environment.user ?? '',
        port: environment.port === undefined ? '' : String(environment.port),
        identityFile: environment.identityFile ?? '',
        dataDir: environment.dataDir ?? '',
    };
}

const hasControlCharacter = (text: string) =>
    [...text].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);

/** A path the main process hands to `ssh` or to a command on the server: not an option, and one line. */
const isValidPath = (path: string) => !path.startsWith('-') && !hasControlCharacter(path);

/** The port as a number: nothing for an empty field, `NaN` for text that is not a whole number. */
function portOf(text: string): number | undefined {
    const trimmed = text.trim();

    if (trimmed === '') return undefined;

    return /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
}

/**
 * What is wrong with the fields, by field, in words the person can act on; empty when the environment can be saved. The checks are the ones the main process makes
 * (`isValidRemoteHost` and the others of `shared/remote`), so what passes here is not refused there for its form.
 */
export function validateFields(fields: EnvironmentFields): EnvironmentErrors {
    const errors: EnvironmentErrors = {};
    const name = fields.name.trim();
    const host = fields.host.trim();
    const user = fields.user.trim();
    const port = portOf(fields.port);
    const identityFile = fields.identityFile.trim();
    const dataDir = fields.dataDir.trim();

    if (name === '') errors.name = 'Give it a name';
    else if (name.length > NAME_MAX_LENGTH) errors.name = `Use ${NAME_MAX_LENGTH} characters or fewer`;

    if (host === '') errors.host = 'Enter a host name or an address';
    else if (!isValidRemoteHost(host)) errors.host = 'Use a host name, an address or an ssh alias, without spaces';

    if (user !== '' && !isValidRemoteUser(user)) errors.user = 'Start with a letter, and use no spaces';

    if (port !== undefined && !isValidRemotePort(port)) errors.port = 'Use a number from 1 to 65535';

    if (identityFile !== '' && !isValidPath(identityFile)) errors.identityFile = 'Use a path that has no leading dash';

    if (dataDir !== '' && !isValidPath(dataDir)) errors.dataDir = 'Use a path that has no leading dash';

    return errors;
}

/** The environment to save: trimmed, with the optional fields left out when they are empty. `id` replaces an environment instead of adding one. */
export function inputOf(fields: EnvironmentFields, id?: string): RemoteEnvironmentInput {
    const user = fields.user.trim();
    const port = portOf(fields.port);
    const identityFile = fields.identityFile.trim();
    const dataDir = fields.dataDir.trim();

    return {
        ...(id !== undefined && { id }),
        name: fields.name.trim(),
        host: fields.host.trim(),
        ...(user !== '' && { user }),
        ...(port !== undefined && { port }),
        ...(identityFile !== '' && { identityFile }),
        ...(dataDir !== '' && { dataDir }),
    };
}

/** Whether the fields differ from the environment they were made from: saving an unchanged form does nothing. */
export function isChanged(fields: EnvironmentFields, environment: RemoteEnvironment | undefined): boolean {
    const was = fieldsOf(environment);

    return (Object.keys(was) as Array<keyof EnvironmentFields>).some(key => fields[key].trim() !== was[key]);
}
