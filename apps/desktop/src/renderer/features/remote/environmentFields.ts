import * as m from '@clowdy/i18n/messages';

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

/** Validate IPv6 without interpreting its last segment as a port. */
function isIPv6(host: string): boolean {
    try {
        return new URL(`http://[${host}]/`).hostname.startsWith('[');
    } catch {
        return false;
    }
}

/** Parse a target only when its user, host and optional port are unambiguous. */
function targetOf(text: string): { host: string; user?: string; port?: string } | undefined {
    const parts = text.trim().split('@');
    if (parts.length > 2) return undefined;
    const user = parts.length === 2 ? parts[0] : undefined;
    if (user !== undefined && !isValidRemoteUser(user)) return undefined;
    const address = parts.at(-1)!;
    let host = address;
    let port: string | undefined;
    if (address.startsWith('[')) {
        const match = /^\[([0-9a-fA-F:.]+)\](?::(\d+))?$/.exec(address);
        if (!match || !isIPv6(match[1])) return undefined;
        host = match[1];
        port = match[2];
    } else {
        const colons = [...address].filter(char => char === ':').length;
        if (colons === 1) {
            const match = /^([^:]+):(\d+)$/.exec(address);
            if (!match) return undefined;
            [, host, port] = match;
        } else if (colons > 1 && !isIPv6(address)) return undefined;
    }
    if (!isValidRemoteHost(host) || (port !== undefined && !isValidRemotePort(Number(port)))) return undefined;
    return { host, user, port };
}

/** Move target components into empty fields, leaving conflicts visible for correction. */
export function normalizeTarget(fields: EnvironmentFields): EnvironmentFields {
    const target = targetOf(fields.host);
    if (!target || (target.user && fields.user.trim()) || (target.port && fields.port.trim())) return fields;
    return { ...fields, host: target.host, user: target.user ?? fields.user, port: target.port ?? fields.port };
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

    if (name.length > NAME_MAX_LENGTH)
        errors.name = m.desktop_connections_use_v0_characters_or_fewer({ v0: NAME_MAX_LENGTH });

    if (host === '') errors.host = m.desktop_connections_enter_a_host_name_or_an_address();
    else if (!targetOf(host)) errors.host = m.desktop_connections_use_a_host_name_or_user_host_without_spaces();
    else if (targetOf(host)?.user && user) errors.user = m.desktop_connections_enter_the_user_only_once();
    if (targetOf(host)?.port && fields.port.trim()) errors.port = m.desktop_connections_enter_the_port_only_once();

    if (user !== '' && !isValidRemoteUser(user))
        errors.user = m.desktop_connections_start_with_a_letter_and_use_no_spaces();

    if (port !== undefined && !isValidRemotePort(port))
        errors.port = m.desktop_connections_use_a_number_from_1_to_65535();

    if (identityFile !== '' && !isValidPath(identityFile))
        errors.identityFile = m.desktop_connections_use_a_path_that_has_no_leading_dash();

    if (dataDir !== '' && !isValidPath(dataDir))
        errors.dataDir = m.desktop_connections_use_a_path_that_has_no_leading_dash();

    return errors;
}

/** The environment to save: trimmed, with the optional fields left out when they are empty. `id` replaces an environment instead of adding one. */
export function inputOf(fields: EnvironmentFields, id?: string): RemoteEnvironmentInput {
    const target = targetOf(fields.host);
    const host = target?.host ?? fields.host.trim();
    const user = target?.user ?? fields.user.trim();
    const port = portOf(target?.port ?? fields.port);
    const identityFile = fields.identityFile.trim();
    const dataDir = fields.dataDir.trim();

    return {
        ...(id !== undefined && { id }),
        name: fields.name.trim() || host.slice(0, NAME_MAX_LENGTH),
        host,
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
