import * as m from '@clowdy/i18n/messages';

import { auth } from '../auth';

import type { BackendProfileAvatarUpdate, BackendBrowserProfile as Profile } from '@clowdy/protocol';

export type { Profile };
export type ProfilePatch = {
    name?: string;
    avatar?: BackendProfileAvatarUpdate;
    preferredLocale?: import('@clowdy/i18n').AppLocale;
};
export const loadProfile = () => auth<Profile>('profile');
export const saveProfile = (patch: ProfilePatch, csrf: string) => auth<Profile>('profile', patch, csrf);

/** Decode locally and re-encode raster pixels, stripping metadata and bounding the request. */
export async function prepareAvatar(file: File): Promise<string> {
    if (!['image/png', 'image/jpeg'].includes(file.type) || file.size > 10 * 1024 * 1024) {
        throw new Error(m.web_choose_a_png_or_jpeg_smaller_than_10_mb());
    }
    const bitmap = await createImageBitmap(file);
    try {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 256;
        const context = canvas.getContext('2d');
        if (!context) throw new Error(m.web_couldn_t_prepare_this_image());
        const side = Math.min(bitmap.width, bitmap.height);
        context.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, 256, 256);
        for (const quality of [0.9, 0.75, 0.5, 0.3]) {
            const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
            if (blob && blob.size <= 64 * 1024) {
                return await new Promise<string>((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onload = () => resolve(String(reader.result));
                    reader.onerror = () => reject(new Error(m.web_couldn_t_read_this_image()));
                    reader.readAsDataURL(blob);
                });
            }
        }
        throw new Error(m.web_choose_a_simpler_image_smaller_than_64_kb());
    } finally {
        bitmap.close();
    }
}
