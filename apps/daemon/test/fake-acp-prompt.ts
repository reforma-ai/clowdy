import { PROVIDER_ATTRIBUTION_OFF, PROVIDER_ATTRIBUTION_ON, PULL_REQUEST_ATTRIBUTION_TURN } from '../src/runs/prompts';

const SUFFIXES = [
    `\n\n${PROVIDER_ATTRIBUTION_OFF}\n\n${PULL_REQUEST_ATTRIBUTION_TURN}`,
    `\n\n${PROVIDER_ATTRIBUTION_ON}\n\n${PULL_REQUEST_ATTRIBUTION_TURN}`,
    `\n\n${PULL_REQUEST_ATTRIBUTION_TURN}`,
];

/** Keep the runtime instructions in the prompt, but do not run them as fake agent directives. */
export function scriptLines(text: string): string[] {
    const suffix = SUFFIXES.find(candidate => text.endsWith(candidate));
    return (suffix ? text.slice(0, -suffix.length) : text).split('\n');
}
