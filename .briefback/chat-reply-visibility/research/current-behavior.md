# Chat reply visibility

The Antigravity chat `cht_01MB7VAWWK67TK4GNNVJ9ND4JZ` has three completed assistant items after the user's follow-up. The first answers the release-process question and mentions a one-time setup step. The next reports tests in progress. The last reports the completed rename. The daemon recorded all three as completed assistant text with no presentation metadata.

The application currently treats the last completed nonempty assistant message as the answer and folds preceding assistant messages with other work. The daemon's ACP mapper and turn writer carry message text and boundaries, but the persisted transcript cannot identify which messages contain a direct answer.

Use an explicit marker for status-only updates. Keep ordinary messages visible when the distinction is available. The user confirmed that existing history does not need a migration or reclassification.
