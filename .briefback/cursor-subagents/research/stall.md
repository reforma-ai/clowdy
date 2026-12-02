# The reported stall

## Summary

The Task in `cht_01M8P2WTXKTXE4MK4Q85BFYC6H` was a Cursor subagent that Clowdy could only show as one tool call. It ran for about 11.8 minutes, then completed. Nothing in the stored stream says the process hung, asked a question, or lost the session.

## What was stored

Read-only look at the dev daemon database on 2026-12-02. The chat has one run:

| Field | Value |
| --- | --- |
| Chat | `cht_01M8P2WTXKTXE4MK4Q85BFYC6H` |
| Run | `run_01M8P2WTYHEYPA0Y5EKG6KNJGJ` |
| Engine | `cursor` |
| Model | `grok-4.7` |
| Session | `e65294c0-7f8e-4338-b655-76856944b663` |
| Status | `succeeded` |
| Started | 2026-11-30 11:19:29 UTC |
| Finished | 2026-11-30 12:25:22 UTC |

No other run has that `parent_run_id` or `root_run_id`. There is no native child.

Stream item seq 243, `at` 2026-11-30T12:11:25.678Z:

- kind `tool`, state `done`
- name `Task: Review removal line`
- tool call id `call-1f800aa8-e019-411c-9962-1e980ca51fc0-21` / `fc_ddd9ec46-2fde-9419-8f3f-c370e4faae46_0`
- input keys `_toolName`, `prompt`, `description`. Description `Review removal line`. Prompt starts as a review brief and is 2504 characters. No `subagentType` in the stored input.
- output, 42 characters: `{"durationMs":707537,"isBackground":false}`

`707537` ms is 11 minutes 47.5 seconds. The next item, seq 244, is reasoning at 2026-11-30T12:23:16.419Z. The gap from the tool's timestamp to that reasoning is 710.7 seconds. The reasoning says the reviewer made changes and the parent is about to look at the diff. Seq 245 is a `Bash` whose output is a git status that includes edits.

The 283 items on the run are only `user`, `reasoning`, `assistant`, and `tool`. There is no question and no approval. Tool names are Read, Grep, Edit, Bash, and that one Task.

`clowdy chat read` on the chat does not include tool calls. A search for the literal `Task` in visible message text found nothing. The tool row is only in `stream_items`.

## How that matches the wire

The title form `Task: Review removal line` is the bundle's `taskToolCall` summary (`Task: ${description}`). The output object is exactly `extractToolCallOutput` for a successful Task: `durationMs` and `isBackground`, and no text content. That is what a client sees for the whole wait when it did not advertise `_meta.subagents`: `pending`, `in_progress`, then one `completed` with that `rawOutput`.

Clowdy's Cursor spec does not advertise the capability, so this November 30 session was on that path. The parent model still knew the reviewer had edited files, because Cursor's own runtime gets the subagent result. The ACP tool result Clowdy stored does not contain it. The probe on 2026-12-02 reproduced the same `rawOutput` shape, and the child's only text (`pineapple`) arrived as a parent message afterward, not inside the tool.

In the separate probe, `cursor/task` was sent when the task completed, and a method-not-found answer did not stop the turn. The historical stream contains no question or approval, but without its ACP traffic we cannot rule out an internal wait or determine why the review took so long. The UI had no child events to show.

## What was not established

The historical ACP byte stream was not captured, so the 707537 ms figure is the value Cursor put in the tool result, not a clock on the child process. The probe that reproduced the result shape used a tiny read, not a review, and not `grok-4.7`. Nothing in the stored run shows a retry loop or a stuck permission, and nothing rules out a slow model call inside the subagent. The visible effect Clowdy can fix is the missing child, not the 12 minutes of work.
