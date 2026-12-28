import type { SshApprovalRequest, SshKeysBridge, SshSharingState } from '../../bridge/sshKeys';

/**
 * A development page with `&sshKeys` lends keys in memory: `&sshKeys=on` has a device switched on, with kept answers. `&sshAsk=` opens the dialog:
 * `login`, `unknown`, `unverified`, `git` or `many`.
 */
export function fixtureSshKeys(search: string): SshKeysBridge | undefined {
    const params = new URLSearchParams(search);
    if (!params.has('sshKeys') && !params.has('sshAsk')) return undefined;
    const enabled = params.get('sshKeys') === 'on';
    const device = 'enrolled:team:machine_linux';
    let state: SshSharingState = {
        supported: true,
        devices: [{ id: device, enabled, ready: true }],
        keys: [
            { fingerprint: 'SHA256:a', name: 'Production', type: 'ECDSA', source: 'secretive', shared: true },
            { fingerprint: 'SHA256:b', name: 'GitHub', type: 'ED25519', source: 'onepassword', shared: true },
            { fingerprint: 'SHA256:c', name: 'YubiKey', type: 'ED25519-SK', source: 'agent', shared: true },
            { fingerprint: 'SHA256:d', name: 'id_rsa', type: 'RSA', source: 'file', shared: false },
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
        touchId: false,
        touchIdAvailable: true,
    };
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
        key: { name: 'Production', source: 'secretive' },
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
        key: { name: 'GitHub', source: 'onepassword' },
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
            if (update.type === 'device')
                state = {
                    ...state,
                    devices: [
                        ...state.devices.filter(({ id }) => id !== update.id),
                        { id: update.id, enabled: update.enabled, ready: true },
                    ],
                };
            if (update.type === 'key')
                state = {
                    ...state,
                    keys: state.keys.map(key =>
                        key.fingerprint === update.fingerprint ? { ...key, shared: update.shared } : key
                    ),
                };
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
