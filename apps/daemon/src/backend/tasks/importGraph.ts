import { MAX_TASK_DEPTH } from '@clowdy/protocol';

/**
 * The parent of each imported task that keeps the Space a forest of at most `MAX_TASK_DEPTH` levels. A link that names an
 * unknown task, closes a cycle or goes too deep is left out, and its task becomes a root. `existing` holds the parents of
 * the tasks the Space already has: none of them can be inside an imported task.
 */
export function importedParents(
    tasks: readonly { id: string; parentId?: string | null }[],
    existing: ReadonlyMap<string, string | null> = new Map()
): Map<string, string> {
    const parents = new Map(existing);
    for (const task of tasks) parents.set(task.id, task.parentId ?? null);
    const accepted = new Map<string, string>();
    const depths = new Map<string, number>();
    for (const task of tasks) {
        const path: string[] = [];
        const onPath = new Set<string>();
        let top: string | null = task.id;
        while (top !== null && parents.has(top) && !depths.has(top) && !onPath.has(top)) {
            path.push(top);
            onPath.add(top);
            top = parents.get(top) ?? null;
        }
        // From the highest task down: a top without a depth is unknown or closes a cycle, so the link to it is dropped.
        for (let i = path.length - 1; i >= 0; i--) {
            const id = path[i]!;
            const parentId = i === path.length - 1 ? top : path[i + 1]!;
            const depth = (parentId === null ? 0 : (depths.get(parentId) ?? 0)) + 1;
            const kept = depth > 1 && depth <= MAX_TASK_DEPTH;
            depths.set(id, kept ? depth : 1);
            if (kept && !existing.has(id)) accepted.set(id, parentId!);
        }
    }
    return accepted;
}

/** The dependencies between known tasks, without a repeated one and without those that close a cycle. */
export function importedDependencies(
    tasks: readonly { id: string; dependsOn?: readonly string[] }[],
    known: ReadonlySet<string>
): [taskId: string, dependsOnId: string][] {
    const graph = new Map(
        tasks.map(task => [task.id, [...new Set(task.dependsOn ?? [])].filter(id => known.has(id))] as const)
    );
    const accepted: [string, string][] = [];
    const state = new Map<string, 'open' | 'done'>();
    for (const task of tasks) {
        if (state.has(task.id)) continue;
        state.set(task.id, 'open');
        const stack = [{ id: task.id, next: 0 }];
        while (stack.length > 0) {
            const top = stack.at(-1)!;
            const dependencyId = graph.get(top.id)?.[top.next++];
            if (dependencyId === undefined) {
                state.set(top.id, 'done');
                stack.pop();
                continue;
            }
            const seen = state.get(dependencyId);
            if (seen === 'open') continue;
            accepted.push([top.id, dependencyId]);
            if (seen === undefined) {
                state.set(dependencyId, 'open');
                stack.push({ id: dependencyId, next: 0 });
            }
        }
    }
    return accepted;
}
