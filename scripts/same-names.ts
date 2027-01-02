/**
 * Finds files that differ only by case, with or without the extension of a script. On the disks of macOS and Windows an import of one of them may give the other.
 */
const files = Bun.spawnSync(['git', 'ls-files', '--cached', '--others', '--exclude-standard']).stdout.toString();
const known = new Map<string, string>();
const pairs: string[] = [];
for (const file of files.split('\n').filter(Boolean)) {
    const name = file.replace(/(\.d)?\.[cm]?[jt]sx?$/, '');
    const other = known.get(name.toLowerCase());
    if (other && other !== name) pairs.push(`${other} and ${name}`);
    known.set(name.toLowerCase(), name);
}
if (pairs.length > 0) {
    console.error(`These names differ only by case, which breaks the build on macOS and Windows:\n${pairs.join('\n')}`);
    process.exit(1);
}
