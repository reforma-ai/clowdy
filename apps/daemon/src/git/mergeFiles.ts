import { gitAnswer, gitRead } from '../domain/git';
import { conflict, unavailable } from '../errors';

/** A three-way merge can replace ignored files even with --no-overwrite-ignore. */
export async function protectIgnoredFiles(
    cwd: string,
    local: string,
    mergedTree: string,
    branch: string,
    source: string
): Promise<void> {
    const incoming = await gitRead(cwd, ['diff', '--name-only', '-z', local, mergedTree, '--'], {
        parsed: true,
    });
    if (!incoming.ok) throw unavailable(`Couldn't inspect incoming changes for ${branch}`);
    const incomingPaths = incoming.stdout.split('\0').filter(Boolean);
    if (incomingPaths.length === 0) return;

    const ignored = await gitRead(cwd, [
        'ls-files',
        '--others',
        '--ignored',
        '--exclude-standard',
        '--directory',
        '-z',
    ]);
    if (!ignored.ok) throw unavailable(`Couldn't check local files in ${branch}`);
    if (!ignored.stdout) return;

    const fold =
        process.platform === 'darwin' ||
        process.platform === 'win32' ||
        (await gitAnswer(cwd, ['config', '--type=bool', '--get', 'core.ignoreCase'])) === 'true';
    const key = (name: string) => (fold ? name.normalize('NFC').toLowerCase() : name);
    const ignoredFiles = new Set<string>();
    const ignoredDirs = new Map<string, string[]>();
    const ancestorDirs = new Set<string>();
    const recordFile = (raw: string) => {
        // Git also lists an embedded checkout as an opaque directory. Protect everything under it.
        const file = key(raw.replace(/\/$/, ''));
        ignoredFiles.add(file);
        for (let slash = file.indexOf('/'); slash >= 0; slash = file.indexOf('/', slash + 1))
            ancestorDirs.add(file.slice(0, slash));
    };

    for (const entry of ignored.stdout.split('\0').filter(Boolean)) {
        if (entry.endsWith('/')) {
            const dir = entry.slice(0, -1);
            const folded = key(dir);
            const sameName = ignoredDirs.get(folded);
            if (sameName) sameName.push(dir);
            else ignoredDirs.set(folded, [dir]);
            ancestorDirs.add(folded);
            for (let slash = folded.indexOf('/'); slash >= 0; slash = folded.indexOf('/', slash + 1))
                ancestorDirs.add(folded.slice(0, slash));
        } else {
            recordFile(entry);
        }
    }

    // Expand collapsed ignored directories only when an incoming path descends into them.
    const dirsToExpand = new Set<string>();
    for (const name of incomingPaths) {
        const file = key(name);
        for (let slash = file.indexOf('/'); slash >= 0; slash = file.indexOf('/', slash + 1)) {
            for (const rawDir of ignoredDirs.get(file.slice(0, slash)) ?? []) dirsToExpand.add(rawDir);
        }
    }
    if (dirsToExpand.size > 0) {
        const expanded = await gitRead(cwd, [
            '--literal-pathspecs',
            'ls-files',
            '--others',
            '--ignored',
            '--exclude-standard',
            '-z',
            '--',
            ...[...dirsToExpand].map(dir => `${dir}/`),
        ]);
        if (!expanded.ok) throw unavailable(`Couldn't check local files in ${branch}`);
        for (const file of expanded.stdout.split('\0').filter(Boolean)) recordFile(file);
    }

    for (const name of incomingPaths) {
        const file = key(name);
        let collision = ancestorDirs.has(file) || ignoredFiles.has(file);
        for (let slash = file.indexOf('/'); !collision && slash >= 0; slash = file.indexOf('/', slash + 1)) {
            collision = ignoredFiles.has(file.slice(0, slash));
        }
        if (collision) throw conflict(`Merging ${source} into ${branch} could overwrite an ignored file at ${name}`);
    }
}
