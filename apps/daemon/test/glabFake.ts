import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { Glab } from '../src/gitlab/glab';
import { GitLabHosts } from '../src/gitlab/hosts';
import { tempDir } from './helpers';

/**
 * A `glab` that answers `glab api --hostname <host> [--method POST] <endpoint> [-f key=value]...` from `state/routes.json` (`{ "<host> [POST ]<endpoint>": { status, body } }`, an
 * unknown endpoint is a 404), and `glab config get git_protocol --host <host>` from `state/protocol-<host>` (else `ssh`). Each call is logged to `state/calls.log`, and the fields of
 * each POST to `state/posts.log` as one JSON line.
 */
const GLAB = `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const state = join(dirname(process.argv[1]), '..', 'state');
const args = process.argv.slice(2);
appendFileSync(join(state, 'calls.log'), args.join(' ') + '\\n');
if (args[0] === '--version') { console.log('glab 1.117.0 (test)'); process.exit(0); }
if (args[0] === 'auth') {
    const hostname = args.includes('--hostname') ? args[args.indexOf('--hostname') + 1] : undefined;
    const specific = join(state, 'auth-' + hostname + '.json');
    const file = hostname && existsSync(specific) ? specific : join(state, 'auth.json');
    const auth = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { code: 1, output: '' };
    if (auth.delayMs) await Bun.sleep(auth.delayMs);
    process.stderr.write(auth.output); process.exit(auth.code);
}
if (args[0] === 'config') {
    const host = args[args.indexOf('--host') + 1];
    const file = join(state, 'protocol-' + host);
    console.log(existsSync(file) ? readFileSync(file, 'utf8').trim() : 'ssh');
    process.exit(0);
}
if (args[0] !== 'api') process.exit(2);
const host = args[args.indexOf('--hostname') + 1];
const rest = args.slice(args.indexOf('--hostname') + 2);
let method = 'GET';
let endpoint;
const fields = {};
for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--method') method = rest[++i];
    else if (rest[i] === '-f' || rest[i] === '-F') { const [key, ...value] = rest[++i].split('='); fields[key] = value.join('='); }
    else if (endpoint === undefined) endpoint = rest[i];
}
if (method !== 'GET') appendFileSync(join(state, 'posts.log'), JSON.stringify({ host, method, endpoint, fields }) + '\\n');
const routes = existsSync(join(state, 'routes.json')) ? JSON.parse(readFileSync(join(state, 'routes.json'), 'utf8')) : {};
const route = routes[host + ' ' + (method === 'GET' ? '' : method + ' ') + endpoint] ?? { status: 404, body: { message: '404 Not Found' } };
process.stdout.write(JSON.stringify(route.body));
if ((route.status ?? 200) >= 300) { process.stderr.write('glab: ' + JSON.stringify(route.body?.message ?? 'error') + ' (HTTP ' + route.status + ')\\n'); process.exit(1); }
`;

type Route = { status?: number; body: unknown };

/** A machine with a stand-in `glab` on a `PATH` of its own, the GitLab hosts in a database of their own, and a `Glab` that finds the stand-in. */
export class GlabStandIn {
    readonly root = tempDir('glab-fake');
    readonly bin = join(this.root, 'bin');
    readonly state = join(this.root, 'state');
    readonly routes: Record<string, Route> = {};
    readonly db = new Database(':memory:');
    readonly hosts: GitLabHosts;
    readonly glab: Glab;

    constructor({ installed = true, authStatusTimeoutMs }: { installed?: boolean; authStatusTimeoutMs?: number } = {}) {
        mkdirSync(this.bin);
        mkdirSync(this.state);
        if (installed) {
            writeFileSync(join(this.bin, 'glab'), GLAB);
            chmodSync(join(this.bin, 'glab'), 0o755);
        }
        this.db.run('CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
        this.glab = new Glab({ env: this.env, fallbackPaths: [], authStatusTimeoutMs });
        this.hosts = new GitLabHosts(this.db, this.glab);
    }

    env = (): Record<string, string> => ({ PATH: this.bin, HOME: this.root });

    /** What GitLab answers to `endpoint` on `host`; `method` other than GET for a write. */
    reply(host: string, endpoint: string, body: unknown, status = 200, method = 'GET'): void {
        this.routes[`${host} ${method === 'GET' ? '' : `${method} `}${endpoint}`] = { status, body };
        writeFileSync(join(this.state, 'routes.json'), JSON.stringify(this.routes));
    }

    signIn(host: string, username = 'maria'): void {
        this.reply(host, 'user', { username });
    }

    protocol(host: string, protocol: 'ssh' | 'https'): void {
        writeFileSync(join(this.state, `protocol-${host}`), protocol);
    }

    /** Every call but the `--version` that finds the program. */
    calls(): string[] {
        const path = join(this.state, 'calls.log');

        return existsSync(path)
            ? readFileSync(path, 'utf8')
                  .trim()
                  .split('\n')
                  .filter(line => line !== '--version')
            : [];
    }

    posts(): Array<{ host: string; method: string; endpoint: string; fields: Record<string, string> }> {
        const path = join(this.state, 'posts.log');

        return existsSync(path)
            ? readFileSync(path, 'utf8')
                  .trim()
                  .split('\n')
                  .map(line => JSON.parse(line))
            : [];
    }
}
