import { win32 } from 'node:path';

/** Windows PowerShell ships in the system directory, outside the user's search path. */
export function windowsPowerShell(systemRoot: string | undefined): string | undefined {
    return systemRoot && /^[a-z]:\\[^\r\n]+$/i.test(systemRoot)
        ? win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        : undefined;
}
