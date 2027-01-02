# Roles of the Organization

Task `CLO-1141`. Decisions 6, 12 and 59 in [decisions](decisions.md). Roles as task assignees are `CLO-1349`, in [assignees](assignees.md).

## Data

- Cloud keeps one list for each Organization in `scoped_settings` (scope `organization-roles`, the ID of the Organization), with a revision. That table exists in SQLite and Postgres, so the schema does not change.
- The list holds whole roles with the fields a role has today (`DelegationRoleProfile`), built-in ones included. Default is always in it. A built-in role that is not in the list was removed, and can be restored.
- An Organization without a saved list has the built-in roles, at revision 0.
- Beside the list stand the IDs of the devices whose roles were moved into it.

## Commands

| Route | Who | What |
| --- | --- | --- |
| `GET /v1/organizations/:team/roles` | every member | The list, its revision and whether the caller may edit it. An outsider gets `404` |
| `PUT /v1/organizations/:team/roles` | administrators | Replaces the list. A stale revision answers `409` with `reason: 'stale'` and the current list |
| `POST /v1/roles/import` | a device, for its owner | Moves the roles of the device to the Personal organization, once for each device |
| `GET /v1/spaces/:space/settings/resolved` | as before | Also carries `roles`, the list of the Organization of the Space |

The device reads the last one already and keeps the answer for when it is offline. It reads it on connection, every 10 minutes, at the start of a turn, before a thread and before a run from Cloud. The daemon gets no new command, so `BACKEND_WORKSPACE_COMMAND_POLICY` does not change.

## Which roles a chat uses

1. The Space belongs to an Organization and the device has received its list: that list.
2. Otherwise the list of the device: no account, a Space that is only on the device, a Cloud from before this version, a list never received, or a Personal organization nobody has moved roles to yet.

What the device itself denies a role, and what it leaves out of its context, is added to the role of the Organization with the same ID, in every Space. So a list from Cloud can add a restriction on a device and never lift one. Delegation says for which roles this holds.

A role asked for by name in a Space whose list never arrived is refused with that reason and can be asked for again. The same device with a new credential keeps the list it received.

Threads, workflow workers, steps of automations, the catalog in the prompt and the check of an automation all ask `runs/roles.ts`. A thread keeps the snapshot it started with. Limits and model usage are read from the device in both cases.

## Moving

- A device sends its list when it connects. The first one fills an empty Personal organization as it is, removed built-in roles included.
- A later device adds the roles whose ID is missing. A built-in role that only this device changed replaces the unchanged one. It overwrites nothing else, and does not bring back an unchanged built-in role that was removed.
- The list and the mark that the device was moved are written in one transaction, so a restart in the middle repeats the request and changes nothing twice, and a role an administrator deleted later does not return.
- The device remembers for which machine of each Cloud its roles were moved. Another person who pairs the same computer gets a new machine, and the roles of the one before are not moved to them.
- Nothing is deleted on the device.
- A team Organization gets nothing by itself. Its administrator copies roles from another Organization they administer.

## Screens

- Settings, Organizations, an Organization: a Roles section with the existing rows and the existing editor. It says whose roles these are. Members see the same rows and open a role to read it. Administrators also have Add role, Restore and Copy from an Organization.
- The editor saves only what the person changed, over the role as it is now. A field that somebody else changed meanwhile is shown with its current value before it is replaced.
- Delegation keeps limits, model usage and the roles of the device, and says which Spaces use those and where the others are.

## Older versions

- An older device ignores `roles` in the answer and works with its own list.
- An older Cloud answers `404` to the move and sends no `roles`: the device works with its own list, and the section is not shown.
