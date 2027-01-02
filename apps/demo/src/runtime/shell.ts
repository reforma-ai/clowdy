import type { FixtureShellScript } from '@clowdy/app/daemon/fixtureTerminals';

const green = (text: string) => `\x1b[32m${text}\x1b[0m`;
const blue = (text: string) => `\x1b[34m${text}\x1b[0m`;
const dim = (text: string) => `\x1b[2m${text}\x1b[0m`;

const TESTS = [
    `${green('✓')} server/metrics.test.ts ${dim('(12 tests)')}`,
    `${green('✓')} server/period.test.ts ${dim('(11 tests)')}`,
    `${green('✓')} src/data/format.test.ts ${dim('(16 tests)')}`,
    `${green('✓')} src/dashboard/MetricTile.test.tsx ${dim('(9 tests)')}`,
    '',
    `Tests  ${green('48 passed')} ${dim('(48)')}`,
];

/** The commands that the terminals of the demo answer. */
const ANSWERS: Record<string, string[]> = {
    ls: [`${blue('server')}  ${blue('src')}  ${blue('styles')}  README.md  package.json`],
    'git status': [
        'On branch main',
        "Your branch is up to date with 'origin/main'.",
        '',
        'Changes not staged for commit:',
        ...['server/metrics.ts', 'src/dashboard/Dashboard.tsx', 'src/data/format.ts'].map(
            path => `\x1b[31m        modified:   ${path}\x1b[0m`
        ),
    ],
    'bun run test': TESTS,
};

const HELP = `Try ${Object.keys(ANSWERS).map(green).join(', ')}. The rest needs the real app`;

export function createShell(home: string): FixtureShellScript {
    const name = home.split('/').at(-1)!;
    const prompt = `${green(`${name}@clowdy`)} ${blue('~')} $ `;

    return {
        prompt,
        greeting: [`${prompt}bun run test`, ...TESTS, '', HELP].join('\r\n'),
        run: line => (ANSWERS[line] ?? (line === 'help' ? [HELP] : [`${line}: not in this demo`, HELP])).join('\r\n'),
    };
}
