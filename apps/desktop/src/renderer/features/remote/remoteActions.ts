import * as m from '@clowdy/i18n/messages';

import { displayError } from '../../shared/i18nDaemon';

const fallbackMessages = new Map<string, () => string>([
    ["Couldn't read spaces from every backend", () => m.desktop_connections_couldnt_read_spaces()],
    ['Agent access', () => m.desktop_connections_agent_access()],
    ['Enter credential', () => m.desktop_connections_enter_credential()],
    ['Backends are unavailable', () => m.desktop_connections_backends_are_unavailable()],
    [
        'Browser import is available in the desktop app',
        () => m.desktop_connections_browser_import_is_available_in_the_desktop_app(),
    ],
    ['Couldn’t find browser profiles', () => m.desktop_connections_couldn_t_find_browser_profiles()],
    ['Space unavailable', () => m.desktop_connections_space_unavailable()],
    ['Could not save the comment draft', () => m.desktop_connections_could_not_save_the_comment_draft()],
    ['Invalid captured screenshot', () => m.desktop_connections_invalid_captured_screenshot()],
    ['The comment was removed', () => m.desktop_connections_the_comment_was_removed()],
    [
        'Could not finish saving the comment locally',
        () => m.desktop_connections_could_not_finish_saving_the_comment_locally(),
    ],
    ['Could not save the comment', () => m.desktop_connections_could_not_save_the_comment()],
    [
        'The selected area is no longer available. Your comment can still be saved',
        () => m.desktop_connections_the_selected_area_is_no_longer_available_your_comment_can_still_be_saved(),
    ],
    [
        'Comments are unavailable while a password field or embedded frame is visible',
        () => m.desktop_connections_comments_are_unavailable_while_a_password_field_or_embedded_frame_is_visible(),
    ],
    [
        'The selected area changed. Select it again',
        () => m.desktop_connections_the_selected_area_changed_select_it_again(),
    ],
    [
        'Could not change the selection. The previous one is kept',
        () => m.desktop_connections_could_not_change_the_selection_the_previous_one_is_kept(),
    ],
    [
        'Browser comments are unavailable on this page',
        () => m.desktop_connections_browser_comments_are_unavailable_on_this_page(),
    ],
    ['Reload the comment before editing', () => m.desktop_connections_reload_the_comment_before_editing()],
    ['Select the page again', () => m.desktop_connections_select_the_page_again()],
    ['Reload the comment before deleting', () => m.desktop_connections_reload_the_comment_before_deleting()],
    ['Could not update the comment. Try again', () => m.desktop_connections_could_not_update_the_comment_try_again()],
    ["Couldn't read shared preferences", () => m.desktop_connections_couldn_t_read_shared_preferences()],
    ['Preferences changed, try again', () => m.desktop_connections_preferences_changed_try_again()],
    ["Couldn't save shared preferences", () => m.desktop_connections_couldn_t_save_shared_preferences()],
    [
        'Backend account changed; try enrollment again',
        () => m.desktop_connections_backend_account_changed_try_enrollment_again(),
    ],
    ['This app is not connected to a daemon', () => m.desktop_connections_this_app_is_not_connected_to_a_daemon()],
    ['The backend is not connected', () => m.desktop_connections_the_backend_is_not_connected()],
    ['Backend connection changed', () => m.desktop_connections_backend_connection_changed()],
    [
        'This computer is not paired with that backend',
        () => m.desktop_connections_this_computer_is_not_paired_with_that_backend(),
    ],
    ['Choose an existing authorized Space', () => m.desktop_connections_choose_an_existing_authorized_space()],
    [
        'This computer does not have access to that Space',
        () => m.desktop_connections_this_computer_does_not_have_access_to_that_space(),
    ],
    [
        'That Space is already linked to another local Space',
        () => m.desktop_connections_that_space_is_already_linked_to_another_local_space(),
    ],
    ['Backend connection unavailable', () => m.desktop_connections_backend_connection_unavailable()],
    ['Choose an authorized Space in Settings', () => m.desktop_connections_choose_an_authorized_space_in_settings()],
    ['Local backend unavailable', () => m.desktop_connections_local_backend_unavailable()],
    [
        'Machine access changed; reopen its settings',
        () => m.desktop_connections_machine_access_changed_reopen_its_settings(),
    ],
    [
        'Machine sharing changed; reopen its settings',
        () => m.desktop_connections_machine_sharing_changed_reopen_its_settings(),
    ],
    ["You don't have access to that", () => m.desktop_connections_you_don_t_have_access_to_that()],
    [
        'This task changed meanwhile, so the change was not saved',
        () => m.desktop_connections_this_task_changed_meanwhile_so_the_change_was_not_saved(),
    ],
    [
        "Couldn't confirm machine sharing; refresh machine settings",
        () => m.desktop_connections_couldn_t_confirm_machine_sharing_refresh_machine_settings(),
    ],
    [
        "Couldn't create the Space on the backend",
        () => m.desktop_connections_couldn_t_create_the_space_on_the_backend(),
    ],
    [
        "Couldn't make this computer a machine of the backend",
        () => m.desktop_connections_couldn_t_make_this_computer_a_machine_of_the_backend(),
    ],
    [
        "Couldn't give this computer access to the Space",
        () => m.desktop_connections_couldn_t_give_this_computer_access_to_the_space(),
    ],
    ["Couldn't link the Space", () => m.desktop_connections_couldn_t_link_the_space()],
    [
        "Couldn't confirm workspace access; refresh machine settings",
        () => m.desktop_connections_couldn_t_confirm_workspace_access_refresh_machine_settings(),
    ],
]);

/** Render errors at the observation boundary without discarding structured descriptors. */
export function reasonOf(error: unknown): string {
    const message = displayError(error).replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '');
    return fallbackMessages.get(message)?.() ?? message;
}
