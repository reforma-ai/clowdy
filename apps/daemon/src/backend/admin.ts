import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Administrative CLI always authenticates to the running local backend. */
const directory = process.env.CLOWDY_BACKEND_DATA_DIR;
if (!directory) throw new Error('CLOWDY_BACKEND_DATA_DIR is required');
const { port } = JSON.parse(readFileSync(join(directory, 'endpoint.json'), 'utf8'));
const { admin } = JSON.parse(readFileSync(join(directory, 'local-credentials.json'), 'utf8'));
const [command, ...args] = process.argv.slice(2);
let path: string;
let body: unknown;
switch (command) {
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
        path = '/v1/teams';
        body = { name: args[0] };
        break;
    case 'member-set':
        path = '/v1/memberships';
        body = { teamId: args[0], userId: args[1], role: args[2] };
        break;
    case 'member-remove':
        path = '/v1/memberships';
        body = { teamId: args[0], userId: args[1], role: null };
        break;
    case 'machine-create':
        path = '/v1/machines';
        body = { name: args[0], ownerUserId: args[1] };
        break;
    case 'machine-grant':
    case 'machine-revoke':
        path = '/v1/machine-grants';
        body = { machineId: args[0], spaceId: args[1], granted: command === 'machine-grant' };
        break;
    default:
        throw new Error(
            'Expected users, teams, memberships <team>, user-create <name>, team-create <name>, member-set <team> <user> <admin|member>, member-remove <team> <user>, machine-create <name> <owner user>, machine-grant <machine> <space>, machine-revoke <machine> <space>'
        );
}
const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
        authorization: `Bearer ${admin.token}`,
        'x-clowdy-backend-protocol': '1',
        'content-type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
});
console.log(await response.text());
if (!response.ok) process.exitCode = 1;
