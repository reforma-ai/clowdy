import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
    DEFAULT_AUTOMATION_RUN_MINUTES,
    DEFAULT_AUTOMATION_SCRIPT_MINUTES,
    flattenAutomationSteps,
    MAX_AUTOMATION_LANES,
    MAX_AUTOMATION_RUN_MINUTES,
    MAX_AUTOMATION_SCRIPT_MINUTES,
    MAX_AUTOMATION_STEPS,
    MAX_AUTOMATION_TRIGGERS,
    validateAutomationYaml,
} from '@clowdy/protocol';

import { defaultSystemSkillsSource } from '../src/skills/materialize';

const folder = join(defaultSystemSkillsSource(), 'skills', 'automations');
const files = ['SKILL.md', ...readdirSync(join(folder, 'references')).map(name => join('references', name))];

/** Every fenced `yaml` block of the skill is a whole document. */
const EXAMPLES = files.flatMap(file => {
    const text = readFileSync(join(folder, file), 'utf8');
    return [...text.matchAll(/^```yaml\n([\s\S]*?)\n```$/gm)].map(match => ({
        where: `${file}:${text.slice(0, match.index).split('\n').length}`,
        yaml: match[1]!,
    }));
});

/** As Cloud checks a save. The names of devices, folders and roles are for the reader to replace. */
const read = (yaml: string) => validateAutomationYaml(yaml, { requireDevice: true });

describe('the documents the automations skill shows', () => {
    test('has the ready automations and three changes to one of them', () => {
        expect(EXAMPLES.length).toBeGreaterThanOrEqual(7);
    });

    test.each(EXAMPLES)('$where is accepted with nothing to warn about', ({ yaml }) => {
        const { errors, warnings } = read(yaml);
        expect({ errors, warnings }).toEqual({ errors: [], warnings: [] });
    });

    test('a change keeps the id of the step it starts from', () => {
        const upkeep = EXAMPLES.filter(({ yaml }) => yaml.startsWith('name: Nightly upkeep')).map(
            ({ yaml }) => read(yaml).document!
        );
        expect(upkeep).toHaveLength(4);
        for (const changed of upkeep.slice(1)) {
            expect(flattenAutomationSteps(changed.flow).map(({ id }) => id)).toContain('upkeep');
            expect(changed).not.toEqual(upkeep[0]!);
        }
    });

    test('a document with a mistake is refused, so the check above can fail', () => {
        const broken = EXAMPLES.find(({ yaml }) => yaml.includes('continue: lead'))!.yaml.replace(
            'continue: lead',
            'continue: led'
        );
        expect(read(broken).errors).toEqual([expect.objectContaining({ code: 'unknown_agent' })]);
    });
});

test('the format page names the limits of the validator', () => {
    const text = readFileSync(join(folder, 'references', 'format.md'), 'utf8');
    for (const line of [
        `1 to ${MAX_AUTOMATION_TRIGGERS} triggers`,
        `The steps, ${MAX_AUTOMATION_STEPS} at most`,
        `2 to ${MAX_AUTOMATION_LANES} lanes`,
        `| \`run_minutes\` | 1 to ${MAX_AUTOMATION_RUN_MINUTES}, work only and not the time a person is waited for | ${DEFAULT_AUTOMATION_RUN_MINUTES} |`,
        `| \`script_minutes\` | 1 to ${MAX_AUTOMATION_SCRIPT_MINUTES}, for each script | ${DEFAULT_AUTOMATION_SCRIPT_MINUTES} |`,
    ])
        expect(text).toContain(line);
});
