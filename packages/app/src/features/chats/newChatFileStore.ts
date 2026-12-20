import type { DraftFile } from './composerFiles';

type Access = {
    read: (id: string) => readonly DraftFile[] | undefined;
    write: (id: string, files: readonly DraftFile[]) => boolean;
};
const projects = new Map<string, Access>();
export function registerNewChatFiles(project: string, access: Access): void {
    projects.set(project, access);
}
function lookup(key: string): { access: Access; id: string } | undefined {
    const match = /^@new-chat:([^:]+):(.+)$/.exec(key);
    if (!match) return undefined;
    const access = projects.get(match[1]!);
    return access ? { access, id: match[2]! } : undefined;
}
export function readNewChatFiles(key: string): readonly DraftFile[] | undefined {
    const target = lookup(key);
    return target?.access.read(target.id);
}
export function writeNewChatFiles(key: string, files: readonly DraftFile[]): boolean | undefined {
    const target = lookup(key);
    return target?.access.write(target.id, files);
}
