/** Install a package by its exact ID from the Windows Package Manager community source. */
export function wingetInstall(program: string, packageId: string, options: string[] = []) {
    const args = [
        'install',
        '--id',
        packageId,
        '--exact',
        '--source',
        'winget',
        '--accept-package-agreements',
        '--accept-source-agreements',
        ...options,
    ];

    return { program, args, command: ['winget', ...args].join(' ') };
}
