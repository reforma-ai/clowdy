import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { FAKE_TOKEN } from './githubFake';
import { git, REAL_GIT, tempDir } from './helpers';

/**
 * A local smart-HTTP Git server that stands in for github.com: every request needs the App's token as Basic auth, and says 401 without it, as GitHub does of a private
 * repository. `open` serves reads without one, as of a public repository. `other` is the token of another account that is let in as well.
 */
export function startGitHubGit({
    token = FAKE_TOKEN,
    open = false,
    other = '',
    tls,
    lets,
}: {
    token?: string;
    open?: boolean;
    other?: string;
    /** Serves HTTPS with this certificate. */
    tls?: { cert: string; key: string };
    /** Decides by the token alone who is let in, in place of `token` and `other`. */
    lets?: (
        token: string | undefined,
        request: { repository: string; write: boolean; path: string }
    ) => boolean | Promise<boolean>;
} = {}) {
    const root = tempDir('github-git-server');
    const basic = `Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
    const others = other && `Basic ${Buffer.from(`other:${other}`).toString('base64')}`;
    const seen: { path: string; authorization: string | null }[] = [];
    const server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        ...(tls && { tls }),
        async fetch(request) {
            const url = new URL(request.url);
            const authorization = request.headers.get('authorization');
            seen.push({ path: `${url.pathname}${url.search}`, authorization });
            const isRead = !`${url.pathname}${url.search}`.includes('git-receive-pack');
            const given = Buffer.from(authorization?.slice(6) ?? '', 'base64')
                .toString()
                .split(':')[1];
            const repository = /^\/(.+?)\.git\//.exec(url.pathname)?.[1] ?? '';
            const isLet = await lets?.(given, { repository, write: !isRead, path: `${url.pathname}${url.search}` });
            if (
                isLet === false ||
                (isLet === undefined &&
                    authorization !== basic &&
                    !(others && authorization === others) &&
                    !(open && isRead))
            )
                return new Response('auth', { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="GitHub"' } });

            const body = request.method === 'POST' ? new Uint8Array(await request.arrayBuffer()) : undefined;
            const child = Bun.spawn([REAL_GIT, 'http-backend'], {
                env: {
                    PATH: process.env.PATH ?? '',
                    GIT_PROJECT_ROOT: root,
                    GIT_HTTP_EXPORT_ALL: '1',
                    GIT_CONFIG_NOSYSTEM: '1',
                    GIT_CONFIG_GLOBAL: '/dev/null',
                    REQUEST_METHOD: request.method,
                    PATH_INFO: url.pathname,
                    QUERY_STRING: url.search.slice(1),
                    CONTENT_TYPE: request.headers.get('content-type') ?? '',
                    HTTP_CONTENT_ENCODING: request.headers.get('content-encoding') ?? '',
                    HTTP_GIT_PROTOCOL: request.headers.get('git-protocol') ?? '',
                    REMOTE_USER: 'x-access-token',
                    REMOTE_ADDR: '127.0.0.1',
                    ...(body && { CONTENT_LENGTH: String(body.length) }),
                },
                stdin: body ?? 'ignore',
                stdout: 'pipe',
                stderr: 'ignore',
            });
            const output = Buffer.from(await new Response(child.stdout).arrayBuffer());
            await child.exited;
            const split = output.indexOf('\r\n\r\n');
            const headers = new Headers();
            let status = 200;
            for (const line of output.subarray(0, split).toString('utf8').split('\r\n')) {
                const [name, ...rest] = line.split(':');
                const value = rest.join(':').trim();
                if (name!.toLowerCase() === 'status') status = Number.parseInt(value, 10);
                else headers.append(name!, value);
            }
            return new Response(output.subarray(split + 4), { status, headers });
        },
    });

    return {
        url: `${tls ? 'https' : 'http'}://127.0.0.1:${server.port}`,
        /** Whether every request that signed in did so with the App's token. */
        onlyApp: () => seen.every(({ authorization }) => authorization === null || authorization === basic),
        seen,
        /** Puts what `from` has on `main` on the server as `<owner>/<name>` and gives the bare repository. */
        host(fullName: string, from: string): string {
            const bare = join(root, `${fullName}.git`);
            mkdirSync(join(bare, '..'), { recursive: true });
            if (existsSync(bare)) rmSync(bare, { recursive: true, force: true });
            git(from, 'clone', '-q', '--bare', from, bare);
            git(bare, 'config', 'http.receivepack', 'true');
            return bare;
        },
        stop: () => server.stop(true),
    };
}

export type GitHubGitServer = ReturnType<typeof startGitHubGit>;
