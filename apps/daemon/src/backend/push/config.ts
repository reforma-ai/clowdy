import { createPrivateKey, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';

import { ApnsProvider } from './apns';
import { FcmProvider } from './fcm';
import { vapidConfig, WebPushProvider } from './web';

import type { ApnsConfig } from './apns';
import type { FcmConfig } from './fcm';
import type { PushPlatform, PushProvider } from './provider';
import type { VapidConfig } from './web';

export interface BackendPushConfig {
    fcm?: FcmConfig;
    apns?: ApnsConfig;
    web?: VapidConfig;
}

export type PushProviders = Partial<Record<PushPlatform, PushProvider>> & {
    web?: Pick<WebPushProvider, 'send' | 'vapidPublicKey'>;
};

const FCM = 'CLOWDY_BACKEND_FCM_SERVICE_ACCOUNT';
const APNS_KEY = 'CLOWDY_BACKEND_APNS_KEY';
const APNS_KEY_ID = 'CLOWDY_BACKEND_APNS_KEY_ID';
const APNS_TEAM_ID = 'CLOWDY_BACKEND_APNS_TEAM_ID';
const VAPID_PUBLIC = 'CLOWDY_BACKEND_VAPID_PUBLIC_KEY';
const VAPID_PRIVATE = 'CLOWDY_BACKEND_VAPID_PRIVATE_KEY';
const VAPID_SUBJECT = 'CLOWDY_BACKEND_VAPID_SUBJECT';

const serviceAccountSchema = z.object({
    type: z.literal('service_account'),
    project_id: z.string().regex(/^[a-z0-9:.-]{1,100}$/),
    client_email: z.string().min(3).max(320),
    private_key: z.string().min(1),
});

function readSecret(name: string, path: string): string {
    try {
        return readFileSync(path, 'utf8');
    } catch {
        throw new Error(`${name} names a file that cannot be read`);
    }
}

function privateKey(name: string, pem: string, type: 'rsa' | 'ec'): KeyObject {
    let key: KeyObject | undefined;
    try {
        key = createPrivateKey(pem);
    } catch {
        // The error of the parser could quote the file.
    }
    if (key?.asymmetricKeyType !== type) throw new Error(`${name} holds no valid private key`);
    return key;
}

function readFcm(path: string): FcmConfig {
    let value: unknown;
    try {
        value = JSON.parse(readSecret(FCM, path));
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
    }
    const account = serviceAccountSchema.safeParse(value);
    if (!account.success) throw new Error(`${FCM} is not the JSON key of a Firebase service account`);
    const { project_id: projectId, client_email: clientEmail, private_key: pem } = account.data;
    return { projectId, clientEmail, privateKey: privateKey(FCM, pem, 'rsa') };
}

/** The keys for pushes. Each platform is on with all its settings and off with none; anything between refuses startup. */
export function readBackendPush(env: Record<string, string | undefined>): BackendPushConfig {
    const text = (name: string) => env[name]?.trim() || undefined;
    const publicVapid = text(VAPID_PUBLIC);
    const privateVapid = text(VAPID_PRIVATE);
    const subject = text(VAPID_SUBJECT);
    if ((publicVapid || privateVapid || subject) && !(publicVapid && privateVapid && subject))
        throw new Error(`${VAPID_PUBLIC}, ${VAPID_PRIVATE} and ${VAPID_SUBJECT} go together`);
    const web =
        publicVapid && privateVapid && subject
            ? vapidConfig(
                  publicVapid,
                  /^[A-Za-z0-9_-]{43}$/.test(privateVapid) ? privateVapid : readSecret(VAPID_PRIVATE, privateVapid),
                  subject
              )
            : undefined;
    const account = text(FCM);
    const key = text(APNS_KEY);
    const keyId = text(APNS_KEY_ID);
    const teamId = text(APNS_TEAM_ID);
    if ((key || keyId || teamId) && !(key && keyId && teamId))
        throw new Error(`${APNS_KEY}, ${APNS_KEY_ID} and ${APNS_TEAM_ID} go together`);
    for (const [name, id] of [
        [APNS_KEY_ID, keyId],
        [APNS_TEAM_ID, teamId],
    ] as const)
        if (id && !/^[A-Z0-9]{10}$/.test(id)) throw new Error(`${name} must be 10 letters and digits`);
    return {
        ...(web && { web }),
        ...(account && { fcm: readFcm(account) }),
        ...(key &&
            keyId &&
            teamId && { apns: { key: privateKey(APNS_KEY, readSecret(APNS_KEY, key), 'ec'), keyId, teamId } }),
    };
}

export function createPushProviders({ fcm, apns, web }: BackendPushConfig): PushProviders {
    return {
        ...(fcm && { android: new FcmProvider(fcm) }),
        ...(apns && { ios: new ApnsProvider(apns) }),
        ...(web && { web: new WebPushProvider(web) }),
    };
}
