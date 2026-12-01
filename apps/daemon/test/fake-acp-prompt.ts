import { PULL_REQUEST_ATTRIBUTION_TURN } from '../src/runs/prompts';

/** Keep the runtime instruction in the prompt, but do not run it as a fake agent directive. */
export function scriptLines(text: string): string[] {
    const suffix = `\n\n${PULL_REQUEST_ATTRIBUTION_TURN}`;
    return (text.endsWith(suffix) ? text.slice(0, -suffix.length) : text).split('\n');
}
