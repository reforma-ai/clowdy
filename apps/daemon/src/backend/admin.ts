import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Administrative CLI always authenticates to the running local backend. */
const directory = process.env.CLOWDY_BACKEND_DATA_DIR;
if (!directory) throw new Error('CLOWDY_BACKEND_DATA_DIR is required');
const endpoint = JSON.parse(readFileSync(join(directory, 'endpoint.json'), 'utf8'));
// A TLS backend with its own certificate: CLOWDY_BACKEND_CA names the PEM file to trust.
const ca = process.env.CLOWDY_BACKEND_CA ? readFileSync(process.env.CLOWDY_BACKEND_CA, 'utf8') : undefined;
const { admin } = JSON.parse(readFileSync(join(directory, 'local-credentials.json'), 'utf8'));
const [command, ...args] = process.argv.slice(2);
let path: string;
let body: unknown;
let method: string | undefined;
switch (command) {
    case 'github-installation-bind':
    case 'github-installation-revoke':
        path = '/v1/github/installations';
        body = { installationId: Number(args[0]), teamId: command === 'github-installation-bind' ? args[1] : null };
        break;
    case 'users':
        path = '/v1/users';
        break;
    case 'teams':
        path = '/v1/teams';
        break;
    case 'memberships':
        path = `/v1/memberships?teamId=${encodeURIComponent(args[0] ?? '')}`;
        break;
    case 'user-create':
        path = '/v1/users';
        body = { name: args[0] };
        break;
    case 'team-create':
    case 'org-create':
        // An Organization with its first administrator, in one write.
        path = '/v1/teams';
        body = { name: args[0], adminUserId: args[1] };
        break;
    case 'member-set': {
        // Optional fourth argument: `all`, or comma-separated Space IDs for Selected Spaces. Without it the scope stays.
        path = '/v1/memberships';
        const scope = args[3];
        body = {
            teamId: args[0],
            userId: args[1],
            role: args[2],
            ...(scope === 'all' && { spaceAccess: 'all' }),
            ...(scope !== undefined &&
                scope !== 'all' && { spaceAccess: 'selected', spaceIds: scope.split(',').filter(Boolean) }),
        };
        break;
    }
    case 'user-disable':
    case 'user-enable':
        path = `/v1/users/${encodeURIComponent(args[0] ?? '')}/state`;
        body = { disabled: command === 'user-disable' };
        break;
    case 'account-setup':
    case 'account-recover':
        path = `/v1/users/${encodeURIComponent(args[0] ?? '')}/setup`;
        method = 'POST';
        break;
    case 'credential-reset':
        path = `/v1/users/${encodeURIComponent(args[0] ?? '')}/credentials`;
        method = 'POST';
        break;
    case 'audit':
        path = `/v1/audit${args[0] ? `?teamId=${encodeURIComponent(args[0])}` : ''}`;
        break;
    case 'member-remove':
        path = '/v1/memberships';
        body = { teamId: args[0], userId: args[1], role: null };
        break;
    case 'machines':
        path = '/v1/machines';
        break;
    case 'pairing-create':
        path = '/v1/pairings';
        body = { ownerUserId: args[0] };
        break;
    case 'machine-grant':
    case 'machine-revoke':
        path = `/v1/machines/${encodeURIComponent(args[0] ?? '')}/spaces`;
        body = { spaceId: args[1], granted: command === 'machine-grant' };
        break;
    case 'machine-remove':
        path = `/v1/machines/${encodeURIComponent(args[0] ?? '')}`;
        method = 'DELETE';
        break;
    default:
        throw new Error(
            'Expected github-installation-bind <installation> <team>, github-installation-revoke <installation>, users, teams, memberships <team>, user-create <name>, org-create <name> <admin user> (alias team-create), member-set <org> <user> <admin|member> [all|<space>,<space>...], member-remove <org> <user>, user-disable <user>, user-enable <user>, account-setup <user>, account-recover <user>, credential-reset <user>, audit [org], machines, pairing-create <owner user>, machine-grant <machine> <space>, machine-revoke <machine> <space>, machine-remove <machine>'
        );
}
const response = await fetch(`${endpoint.url ?? `http://127.0.0.1:${endpoint.port}`}${path}`, {
    method: method ?? (body ? 'POST' : 'GET'),
    ...(ca && { tls: { ca } }),
    headers: {
        authorization: `Bearer ${admin.token}`,
        'x-clowdy-backend-protocol': '1',
        'content-type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
});
console.log(await response.text());
if (!response.ok) process.exitCode = 1;
