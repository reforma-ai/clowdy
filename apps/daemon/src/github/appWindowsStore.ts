import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { join, win32 } from 'node:path';

import { appTokenSchema, PrivateFileAppTokenStore } from './appStore';

import type { AppToken, AppTokenStore } from './appStore';

// Static script only: plaintext enters/exits anonymous pipes, never command arguments or environment.
const script = `
$ErrorActionPreference = 'Stop'
try {
    [Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    Add-Type -AssemblyName System.Security
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    $entropy = [System.Text.Encoding]::UTF8.GetBytes('Clowdy GitHub App tokens v1')
    $scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser
    if ($request.action -eq 'protect') {
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($request.value)
        $result = [Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, $scope))
    } elseif ($request.action -eq 'unprotect') {
        $bytes = [Convert]::FromBase64String($request.value)
        $result = [System.Text.Encoding]::UTF8.GetString([System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $entropy, $scope))
    } else { exit 1 }
    [Console]::Out.Write((@{value = $result} | ConvertTo-Json -Compress))
} catch { exit 1 }
`;

export interface DpapiRequest {
    executable: string;
    args: string[];
    input: string;
    env: Record<string, string>;
}
export type DpapiTransport = (request: DpapiRequest) => Promise<string>;

const transport: DpapiTransport = request =>
    new Promise((resolve, reject) => {
        const child = execFile(
            request.executable,
            request.args,
            {
                env: request.env,
                windowsHide: true,
                timeout: 15000,
                maxBuffer: 65536,
                encoding: 'utf8',
            },
            (error, stdout) => {
                // Never propagate child errors, stderr or stdout into errors/logs
                if (error) reject(new Error('GitHub secure storage unavailable'));
                else resolve(stdout);
            }
        );
        child.stdin?.on('error', () => {});
        child.stdin?.end(request.input, 'utf8');
    });

/** Windows DPAPI CurrentUser requires the daemon user's loaded Windows profile */
export class WindowsDpapi {
    constructor(
        private readonly options: {
            transport?: DpapiTransport;
            platform?: NodeJS.Platform;
            systemRoot?: string;
        } = {}
    ) {}

    async transform(action: 'protect' | 'unprotect', value: string): Promise<string> {
        try {
            if ((this.options.platform ?? process.platform) !== 'win32') throw new Error();
            const root = this.options.systemRoot ?? process.env.SystemRoot;
            if (!root || !/^[a-z]:\\[^\r\n]+$/i.test(root)) throw new Error();
            const output = await (this.options.transport ?? transport)({
                executable: win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
                args: [
                    '-NoLogo',
                    '-NoProfile',
                    '-NonInteractive',
                    '-EncodedCommand',
                    Buffer.from(script, 'utf16le').toString('base64'),
                ],
                input: JSON.stringify({ action, value }),
                env: { SystemRoot: root },
            });
            if (output.length > 65536) throw new Error();
            const parsed: unknown = JSON.parse(output);
            if (
                !parsed ||
                typeof parsed !== 'object' ||
                !('value' in parsed) ||
                typeof parsed.value !== 'string' ||
                !parsed.value ||
                parsed.value.length > 32768
            )
                throw new Error();
            if (action === 'protect' && !/^[A-Za-z0-9+/]+={0,2}$/.test(parsed.value)) throw new Error();
            return parsed.value;
        } catch {
            throw new Error('GitHub secure storage unavailable');
        }
    }
}

/** Only DPAPI ciphertext is written to disk; never fall back to plaintext */
export class WindowsAppTokenStore implements AppTokenStore {
    constructor(
        private readonly directory: string,
        private readonly dpapi = new WindowsDpapi()
    ) {}

    private async prepare() {
        await mkdir(this.directory, { recursive: true });
        if (!(await lstat(this.directory)).isDirectory()) throw new Error();
    }

    async read(): Promise<AppToken | null> {
        try {
            await this.prepare();
            const path = join(this.directory, 'tokens.dpapi');
            let stat;
            try {
                stat = await lstat(path);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
                throw error;
            }
            if (!stat.isFile() || stat.size > 65536) throw new Error();
            const file = await open(path, 'r');
            let ciphertext: string;
            try {
                ciphertext = await file.readFile('utf8');
            } finally {
                await file.close();
            }
            return appTokenSchema.parse(JSON.parse(await this.dpapi.transform('unprotect', ciphertext)));
        } catch {
            throw new Error('GitHub credentials unavailable');
        }
    }

    async write(token: AppToken) {
        let temporary: string | undefined;
        try {
            // Encrypt before opening a file: failure cannot write plaintext or replace the previous record
            const ciphertext = await this.dpapi.transform('protect', JSON.stringify(appTokenSchema.parse(token)));
            await this.prepare();
            temporary = join(this.directory, `${randomUUID()}.tmp`);
            const file = await open(temporary, 'wx');
            try {
                await file.writeFile(ciphertext);
                await file.sync();
            } finally {
                await file.close();
            }
            await rename(temporary, join(this.directory, 'tokens.dpapi'));
        } catch {
            throw new Error('GitHub credentials could not be saved');
        } finally {
            if (temporary) await unlink(temporary).catch(() => {});
        }
    }

    async clear() {
        try {
            await this.prepare();
            await unlink(join(this.directory, 'tokens.dpapi')).catch(error => {
                if (error.code !== 'ENOENT') throw error;
            });
        } catch {
            throw new Error('GitHub credentials could not be removed');
        }
    }
}

/** directory must be an absolute, daemon-owned data path, never a repository path */
export function createAppTokenStore(directory: string): AppTokenStore {
    return process.platform === 'win32' ? new WindowsAppTokenStore(directory) : new PrivateFileAppTokenStore(directory);
}
