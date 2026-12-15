import { createContext, use } from 'react';

export type RevokeBlobUrl = (url: string) => void;

/**
 * Defers revoking a `blob:` URL while the stream's shared `LightboxHost` is showing it,
 * so regrouping or folding a call row never invalidates an open preview.
 */
export const RevokeBlobUrlContext = createContext<RevokeBlobUrl>(url => URL.revokeObjectURL(url));

export function useRevokeBlobUrl(): RevokeBlobUrl {
    return use(RevokeBlobUrlContext);
}
