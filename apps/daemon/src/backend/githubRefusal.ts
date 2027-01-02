import { BackendError } from './errors';

/** Why the GitHub connection of an Organization did not do an operation. The words are for a person, also when an agent passes them on. */
const TEXT = {
    not_configured: 'GitHub is not set up on this Clowdy server',
    not_granted: 'The GitHub connection of the Organization is not allowed for this repository in this Space',
    not_allowed: 'The GitHub connection of the Organization is not allowed to do this in this repository',
    not_installed: 'The Clowdy GitHub App is no longer installed for the Organization, or it is suspended',
    not_covered: 'The Clowdy GitHub App has no access to this repository. Add it to the installation on GitHub',
    missing_permission: 'The Clowdy GitHub App lacks a permission for this. Accept its new permissions on GitHub',
    default_branch:
        'The GitHub connection of the Organization is not allowed to change the default branch here. Push a branch of your own and open a pull request',
    access_ended: 'GitHub stopped taking the access during the operation. Look at what was done, then try again',
    unavailable: 'GitHub did not answer. Try again later',
    device_access_lost: 'The device may no longer work for the automations of this Space',
    device_busy: 'The device cannot take the access now. Try again',
    other_repository: 'This is not the repository of that folder of the Space',
    unknown_chat: 'This chat is not registered in the Space',
    no_run: 'This chat does not belong to a run of an automation that this device works for in this Space',
    not_automation_chat: 'Only the chats of the Automations account use the GitHub connection of the Organization',
} as const;

export type GitHubRefusalReason = keyof typeof TEXT;

/** A refusal whose reason may be told. Anything else that fails around a token stays without its words, which could carry it. */
export class GitHubRefused extends BackendError {
    constructor(readonly reason: GitHubRefusalReason) {
        super('forbidden', TEXT[reason], undefined, { reason });
    }
}
