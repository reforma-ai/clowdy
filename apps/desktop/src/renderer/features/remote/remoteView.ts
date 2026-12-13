import * as m from '@clowdy/i18n/messages';

import type { RemoteEnvironment, RemoteFailure, RemoteStatus } from '../../../shared/remote';
import type { StatusTone } from '../../shared';

/** What this computer is called next to a remote environment: the Mac the app runs on, or the computer on other systems. */
export function thisComputerName(platform: string | undefined = globalThis.window?.desktop?.platform): string {
    return platform === 'win32' || platform === 'linux'
        ? m.desktop_connections_this_computer()
        : m.desktop_connections_this_mac();
}

/** The name in the middle of a sentence: `this Mac`, `this computer`. */
export function thisComputerInSentence(platform = globalThis.window?.desktop?.platform): string {
    return platform === 'win32' || platform === 'linux'
        ? m.desktop_connections_this_computer_sentence()
        : m.desktop_connections_this_mac_sentence();
}

/** Why an action that acts on this computer's disk or programs is off while the window works on a remote environment. */
export function localOnlyHint(): string {
    return m.desktop_connections_available_on_v0_only({ v0: thisComputerInSentence() });
}

/** `user@host:port` as the person would type it to `ssh`, with the port always said and an IPv6 address in brackets. */
export function addressOf({ host, user, port }: Pick<RemoteEnvironment, 'host' | 'user' | 'port'>): string {
    const name = host.includes(':') ? `[${host}]` : host;

    return `${user ? `${user}@` : ''}${name}:${port ?? 22}`;
}

/**
 * What the person runs on the server to see that it runs. The full path, since the install puts the script in `~/.local/bin`, which a shell that was open before may not have on its
 * `PATH` yet (a new login has it).
 */
export const STATUS_COMMAND = '~/.local/bin/clowdy-server status';

export interface StatusView {
    /** The badge: what state the connection is in, in a word or two. */
    label: string;
    tone: StatusTone;
}

const FAILURE_LABELS: Record<RemoteFailure, string> = {
    get 'ssh-missing'() {
        return m.desktop_connections_ssh_missing();
    },
    get unreachable() {
        return m.desktop_connections_unreachable();
    },
    get 'host-key-changed'() {
        return m.desktop_connections_host_key_changed();
    },
    get auth() {
        return m.desktop_connections_key_refused();
    },
    get 'no-daemon'() {
        return m.desktop_connections_server_unavailable();
    },
    get 'protocol-mismatch'() {
        return m.desktop_connections_version_mismatch();
    },
    get unknown() {
        return m.desktop_status_failed();
    },
};

/** The badge of a status. */
export function statusView(status: RemoteStatus, environment?: RemoteEnvironment): StatusView {
    switch (status.state) {
        case 'idle':
            return { label: m.desktop_connections_not_connected(), tone: 'neutral' };
        case 'needs-trust':
            return { label: m.desktop_connections_needs_trust(), tone: 'warning' };
        case 'connecting':
            return { label: m.desktop_connections_connecting(), tone: 'accent' };
        case 'connected':
            return { label: m.desktop_connections_connected(), tone: 'success' };
        case 'reconnecting':
            return { label: m.desktop_connections_reconnecting(), tone: 'warning' };
        case 'failed':
            return {
                label:
                    environment?.transport === 'direct'
                        ? m.desktop_connections_retired()
                        : FAILURE_LABELS[status.failure],
                tone: 'danger',
            };
    }
}

export interface Advice {
    title: string;
    /** What happened and the next step, in plain words. */
    body: string;
    /** A command to run, which the page shows in a field that copies. */
    command?: string;
}

/** What a failed connection means for the person and what to do next. The main process's own message is shown beside it. */
export function failureAdvice(failure: RemoteFailure, environment: RemoteEnvironment): Advice {
    if (environment.transport === 'direct') {
        return {
            title: m.desktop_connections_direct_connections_have_been_retired(),
            body: m.desktop_connections_your_saved_connection_and_credentials_are_preserved_choose_this_computer_or_enroll_the_machine_with_a_backend_ssh_installation_and_tunnels_remain_available(),
        };
    }
    switch (failure) {
        case 'ssh-missing':
            return {
                title: m.desktop_connections_ssh_isn_t_installed_on_this_computer(),
                body: m.desktop_connections_clowdy_reaches_your_server_through_the_ssh_program_install_an_openssh_client_then_connect_again(),
            };
        case 'unreachable':
            return {
                title: m.desktop_connections_can_t_reach_v0({ v0: environment.host }),
                body: m.desktop_connections_check_the_host_name_and_the_port_that_the_server_is_on_and_that_your_network_lets_the_connection_through_then_connect_again(),
            };
        case 'host-key-changed':
            return {
                title: m.desktop_connections_the_server_s_identity_changed(),
                body: m.desktop_connections_ssh_host_key_changed({ v0: environment.host }),
            };
        case 'auth':
            return {
                title: m.desktop_connections_the_server_refused_your_key(),
                body: m.desktop_connections_check_that_the_key_in_ssh_is_listed_in_the_server_s_authorized_keys_or_choose_the_key_file_in_this_environment_s_settings_clowdy_doesn_t_ask_for_passwords(),
            };
        case 'no-daemon':
            return {
                title: m.desktop_connections_clowdy_could_not_reach_the_server(),
                body: m.desktop_connections_ssh_works_but_the_server_did_not_answer_check_its_installation_or_run_this_on_the_server_to_see_why(),
                command: STATUS_COMMAND,
            };
        case 'protocol-mismatch':
            return {
                title: m.desktop_connections_the_server_and_the_app_are_different_versions(),
                body: m.desktop_connections_the_app_and_server_need_compatible_versions_check_the_server_version_and_settings_about(),
            };
        case 'unknown':
            return {
                title: m.desktop_connections_something_went_wrong(),
                body: m.desktop_connections_connect_again_if_it_keeps_failing_check_the_details_below(),
            };
    }
}

/** The file of the server's public host key for a key type SSH reports, which the person compares the fingerprint with (`ssh-keygen -lf <file>` on the server). */
export function hostKeyFile(keyType: string): string {
    const kind = /^ssh-ed25519\b/.test(keyType)
        ? 'ed25519'
        : /^ssh-rsa\b/.test(keyType)
          ? 'rsa'
          : /^ecdsa-/.test(keyType)
            ? 'ecdsa'
            : 'ed25519';

    return `/etc/ssh/ssh_host_${kind}_key.pub`;
}

/** The command the server's owner runs to see the fingerprint of the host key the app was shown. */
export function fingerprintCommand(keyType: string): string {
    return `ssh-keygen -lf ${hostKeyFile(keyType)}`;
}
