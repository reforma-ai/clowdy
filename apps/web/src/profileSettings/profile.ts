import { auth } from '../auth';

import type { BackendProfileAvatarUpdate, BackendBrowserProfile as Profile } from '@clowdy/protocol';

export type { Profile };
export type ProfilePatch = { name?: string; avatar?: BackendProfileAvatarUpdate };
export const loadProfile = () => auth<Profile>('profile');
export const saveProfile = (patch: ProfilePatch, csrf: string) => auth<Profile>('profile', patch, csrf);

/** Decode locally and re-encode raster pixels, stripping metadata and bounding the request. */
export async function prepareAvatar(file: File): Promise<string> {
    if (!['image/png', 'image/jpeg'].includes(file.type) || file.size > 10 * 1024 * 1024) {
        throw new Error('Choose a PNG or JPEG smaller than 10 MB');
    }
    const bitmap = await createImageBitmap(file);
    try {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 256;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Couldn’t prepare this image');
        const side = Math.min(bitmap.width, bitmap.height);
        context.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, 256, 256);
        for (const quality of [0.9, 0.75, 0.5, 0.3]) {
            const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
            if (blob && blob.size <= 64 * 1024) {
                return await new Promise<string>((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onload = () => resolve(String(reader.result));
                    reader.onerror = () => reject(new Error('Couldn’t read this image'));
                    reader.readAsDataURL(blob);
                });
            }
        }
        throw new Error('Choose a simpler image smaller than 64 KB');
    } finally {
        bitmap.close();
    }
}
