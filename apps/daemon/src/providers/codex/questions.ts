import { jsonObject } from '../jsonObject';

/**
 * Switches off `request_user_input` and `request_user_input_async`: both are registered under this one key (read in `core/src/tools/spec_plan.rs` of 0.180.0,
 * whose `app-server` took the dotted key in `thread/start`). Codex offers the first outside its default mode, or when the person turned on
 * `default_mode_request_user_input`. A `CODEX_CONFIG` that is not an object is left for the adapter to report.
 */
export function codexWithoutQuestions(env: Readonly<Record<string, string>>): Record<string, string> | undefined {
    const config = jsonObject(env.CODEX_CONFIG);

    return (
        config && {
            CODEX_CONFIG: JSON.stringify({ ...config, 'tools.experimental_request_user_input.enabled': false }),
        }
    );
}
