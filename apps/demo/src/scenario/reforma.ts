/** The Space for the website's final version of the demo. The name and the mark are Reforma's own; the code and the people are made up. */

import { commit, type DeviceBuilder } from './build';
import { REFORMA_ICON } from './icons';

export const REFORMA = 'prj_reforma';

const FOLDER = 'fld_reforma';
const PATH = '/Users/alex/code/reforma';

export function addReforma(computer: DeviceBuilder, link: { backendId: string; spaceId: string }): void {
    computer.space(
        { id: REFORMA, name: 'Reforma', taskPrefix: 'REF', position: 1, folders: [{ id: FOLDER, path: PATH }] },
        link
    );
    computer.repository(
        PATH,
        'git@github.com:reforma-ai/reforma.git',
        {
            branch: 'main',
            commits: [],
            history: [
                commit(60 * 4, 'feat(editor): show the page as you type', []),
                commit(60 * 22, 'fix(publish): keep the address after a rename', [], 'mia'),
            ],
            uncommitted: [],
            unpushed: 0,
        },
        {
            files: {
                'README.md': '# Reforma\n\nDesign, build and publish a site in one place.\n',
                'package.json':
                    '{\n    "name": "reforma",\n    "private": true,\n    "scripts": {\n        "dev": "vite",\n        "test": "vitest run"\n    }\n}\n',
                'src/editor/Editor.tsx':
                    "import { Canvas } from './Canvas';\n\nexport function Editor({ page }: { page: string }) {\n    return <Canvas page={page} />;\n}\n",
                'src/editor/Canvas.tsx':
                    'export function Canvas({ page }: { page: string }) {\n    return <iframe title={page} src={`/preview/${page}`} />;\n}\n',
            },
            icon: REFORMA_ICON,
        }
    );
}
