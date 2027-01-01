import type {
    SshApprovalRequest,
    SshKeySource,
    SshKeysBridge,
    SshSharedKey,
    SshSharingState,
} from '../../bridge/sshKeys';

const ED25519 = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI';
const ECDSA = 'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBB';

function phoneKey(id: string, name: string): SshSharedKey {
    return {
        fingerprint: `SHA256:${id}`,
        name,
        type: 'ECDSA',
        source: 'secure-enclave',
        shared: true,
        publicKey: `${ECDSA}${id}Qm7xJ4v9Zc2RkT8sLw5Yp3NfHd6GbXe1UaVoKiMqWt0EyBnSrCjPzDgFhAlOu= ${name}`,
    };
}

/**
 * A development page with `&sshKeys` lends keys in memory: `&sshKeys=on` has them switched on, with kept answers, `mobile` is a phone with a key and
 * `mobile-empty` one without. `&sshAsk=` opens the dialog: `login`, `unknown`, `unverified`, `git` or `many`.
 */
export function fixtureSshKeys(search: string): SshKeysBridge | undefined {
    const params = new URLSearchParams(search);
    if (!params.has('sshKeys') && !params.has('sshAsk')) return undefined;
    const mode = params.get('sshKeys');
    const isPhone = mode === 'mobile' || mode === 'mobile-empty';
    const enabled = mode === 'on' || mode === 'mobile';
    const device = 'enrolled:team:machine_linux';
    let state: SshSharingState = {
        supported: true,
        enabled,
        readyDevices: [device],
        keys: isPhone
            ? mode === 'mobile'
                ? [phoneKey('phone', 'iPhone')]
                : []
            : [
                  {
                      fingerprint: 'SHA256:a',
                      name: 'Production',
                      type: 'ECDSA',
                      source: 'secretive',
                      shared: true,
                      publicKey: `${ECDSA}a Production`,
                  },
                  {
                      fingerprint: 'SHA256:b',
                      name: 'GitHub',
                      type: 'ED25519',
                      source: 'onepassword',
                      shared: true,
                      publicKey: `${ED25519}b GitHub`,
                  },
                  {
                      fingerprint: 'SHA256:c',
                      name: 'YubiKey',
                      type: 'ED25519-SK',
                      source: 'agent',
                      shared: true,
                      publicKey: 'sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29tc YubiKey',
                  },
                  {
                      fingerprint: 'SHA256:d',
                      name: 'id_rsa',
                      type: 'RSA',
                      source: 'file',
                      shared: false,
                      publicKey: 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQd id_rsa',
                  },
              ],
        rules: enabled
            ? [
                  {
                      id: '1',
                      deviceId: device,
                      deviceName: 'Build box',
                      allow: true,
                      kind: 'login',
                      host: 'prod.example.com',
                      user: 'deploy',
                  },
                  {
                      id: '2',
                      deviceId: device,
                      deviceName: 'Build box',
                      allow: false,
                      kind: 'login',
                      host: 'backup.example.com',
                      user: 'root',
                  },
                  { id: '3', deviceId: device, deviceName: 'Build box', allow: true, kind: 'signature' },
              ]
            : [],
        touchId: isPhone,
        touchIdAvailable: true,
        ...(isPhone && {
            deviceKind: 'phone',
            canManageKeys: true,
            biometricLabel: 'faceId',
            biometricAlwaysRequired: true,
        }),
    };
    const lent = (name: string, source: SshKeySource): SshApprovalRequest['key'] =>
        isPhone ? { name: 'iPhone', source: 'secure-enclave' } : { name, source };
    const login: SshApprovalRequest = {
        id: 'login',
        deviceName: 'Build box',
        origin: { kind: 'chat', title: 'Release 2.4 to production' },
        kind: 'login',
        user: 'deploy',
        host: 'prod.example.com',
        hostFingerprint: 'SHA256:uNiVztksCsDhcc0u9e8BrTxNbsTZ4qLwQ5bVwxHhJ1A',
        verified: true,
        known: true,
        command: 'ssh deploy@prod.example.com systemctl restart web',
        key: lent('Production', 'secretive'),
        remember: ['once', 'chat', 'always'],
        expiresAt: Date.now() + 60_000,
    };
    const git: SshApprovalRequest = {
        id: 'git',
        deviceName: 'Build box',
        origin: { kind: 'git' },
        kind: 'signature',
        namespace: 'git',
        verified: true,
        known: false,
        key: lent('GitHub', 'onepassword'),
        remember: ['once', 'always'],
        expiresAt: Date.now() + 60_000,
    };
    const asked: Record<string, SshApprovalRequest[]> = {
        login: [login],
        unknown: [{ ...login, known: false }],
        unverified: [{ ...login, known: false, verified: false, remember: ['once'] }],
        git: [git],
        many: [login, git],
    };
    let requests = asked[params.get('sshAsk') ?? ''] ?? [];
    let tell: (requests: SshApprovalRequest[]) => void = () => undefined;
    return {
        state: async () => state,
        update: async update => {
            if (update.type === 'touchId') state = { ...state, touchId: update.enabled };
            if (update.type === 'forget')
                state = { ...state, rules: state.rules.filter(({ id }) => id !== update.rule) };
            if (update.type === 'enabled') state = { ...state, enabled: update.enabled };
            if (update.type === 'key')
                state = {
                    ...state,
                    keys: state.keys.map(key =>
                        key.fingerprint === update.fingerprint ? { ...key, shared: update.shared } : key
                    ),
                };
            if (update.type === 'createKey') {
                const key = phoneKey(`phone${state.keys.length}`, update.name ?? 'iPhone');
                state = { ...state, keys: [...state.keys, key] };
            }
            if (update.type === 'deleteKey')
                state = { ...state, keys: state.keys.filter(key => key.fingerprint !== update.fingerprint) };
            return state;
        },
        onChanged: () => () => undefined,
        requests: async () => requests,
        onRequests: listener => {
            tell = listener;
            return () => undefined;
        },
        answer: async id => {
            requests = requests.filter(request => request.id !== id);
            tell(requests);
        },
    };
}
