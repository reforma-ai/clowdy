import { jsonObject } from '../jsonObject';
import { folded } from './roleContext';

/**
 * Switches off `request_user_input` and `request_user_input_async`: both are registered under this one key (read in `core/src/tools/spec_plan.rs` of 0.180.0,
 * whose `app-server` took the dotted key in `thread/start`). Codex offers the first outside its default mode, or when the person turned on
 * `default_mode_request_user_input`. It goes into one `tools` table with what is there: Codex applies the keys of the override in any order, so a table beside a dotted
 * key of the same name could drop it. A `CODEX_CONFIG` that is not an object is left for the adapter to report.
 */
export function codexWithoutQuestions(env: Readonly<Record<string, string>>): Record<string, string> | undefined {
    const config = jsonObject(env.CODEX_CONFIG);
    if (!config) return undefined;

    const { rest, value } = folded(config, 'tools');

    return {
        CODEX_CONFIG: JSON.stringify({
            ...rest,
            tools: { ...value, experimental_request_user_input: { enabled: false } },
        }),
    };
}
