import manifest from 'material-icon-theme/dist/material-icons.json' with { type: 'json' };
import { expect, it } from 'vitest';

import { iconName } from '../../../../packages/components/src/FileIcon/fileIconTheme';
import { FILE_ICONS, lightManifest } from '../../plugins/lightIcons';
import { createWorld } from './world';

it('has the icon of every file and folder of the scenario in the build', () => {
    const world = createWorld();
    const files = [world.computer, ...Object.values(world.devices)].flatMap(device => [
        ...Object.values(device.files).flatMap(tree => Object.keys(tree)),
        ...device.repositories.flatMap(({ checkout, worktrees }) =>
            [checkout, ...worktrees.map(tree => tree.checkout)].flatMap(({ commits, uncommitted }) =>
                [...commits.flatMap(commit => commit.files), ...uncommitted].map(({ path }) => path)
            )
        ),
    ]);
    const folders = files.flatMap(path =>
        path
            .split('/')
            .slice(0, -1)
            .map((_, index, parts) => parts.slice(0, index + 1).join('/'))
    );
    const used = new Set(
        [true, false].flatMap(light => [
            ...files.map(path => iconName(path, 'file', { light })),
            ...folders.flatMap(path => [true, false].map(open => iconName(path, 'directory', { open, light }))),
        ])
    );
    const { iconDefinitions } = lightManifest(manifest as Parameters<typeof lightManifest>[0], FILE_ICONS);

    expect([...used].filter(name => !(name in iconDefinitions))).toEqual([]);
    expect(FILE_ICONS.filter(name => !(name in iconDefinitions))).toEqual([]);
});
