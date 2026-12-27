import { isUnknownRequest } from '../../daemon/transport';
import { displayError } from '../../shared/i18nDaemon';

/** Why the row of a device setting is off: the Clowdy of the device is from before the setting and has to be updated, or else the row's own words for a failed read. */
export const settingReadError = (failure: unknown, fallback: string): string =>
    isUnknownRequest(failure) ? displayError(failure) : fallback;
