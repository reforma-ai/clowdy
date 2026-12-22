import { backendSettingsSchema } from '@clowdy/protocol';
import { z } from 'zod';

import { digest } from '../crypto';
import { safeNonNegativeInt } from '../http/validation';

import type { JsonObject } from '../http/validation';

/** Public routes whose one-time link is their credential; rate limited per link like setup and invitation links. */
export const AUTH_TOKEN_ROUTES = new Set([
    '/auth/register/inspect',
    '/auth/register/complete',
    '/auth/reset',
    '/auth/email/confirm',
]);

export const SOCIAL_CALLBACK = /^\/auth\/social\/(google|github)\/callback$/;

/** The values of the cookies named `name`, at most four: a sibling on the same host can toss more of the same name. */
export function cookiesNamed(request: Request, name: string): string[] {
    return (request.headers.get('cookie') ?? '')
        .split(';')
        .map(segment => segment.trim())
        .filter(segment => segment.startsWith(`${name}=`))
        .slice(0, 4)
        .map(segment => segment.slice(name.length + 1));
}

export function authRateIdentifier(path: string, body: JsonObject): string | undefined {
    const value =
        path === '/auth/login'
            ? body.login
            : path.startsWith('/auth/desktop/')
              ? body.id
              : path === '/auth/setup' || path.startsWith('/auth/invitations/') || AUTH_TOKEN_ROUTES.has(path)
                ? body.token
                : path === '/auth/social/exchange'
                  ? body.code
                  : path === '/auth/register' || path === '/auth/register/start' || path === '/auth/recover'
                    ? body.email
                    : undefined;
    return typeof value === 'string' ? value : undefined;
}

export function buildAuthCookieNames(backendId: string, origin: string, secure: boolean) {
    const suffix = digest(backendId + origin).slice(0, 24);
    const sessionName = `clowdy_${suffix}`;
    const binderName = `${secure ? '__Host-' : ''}clowdy_social_${suffix}`;
    const signupName = `${secure ? '__Host-' : ''}clowdy_signup_${suffix}`;
    return {
        sessionName,
        binderName,
        signupName,
        sessionCookie: (value: string, age: number) =>
            `${sessionName}=${value}; Path=/auth/; HttpOnly; SameSite=Strict; Max-Age=${age}${secure ? '; Secure' : ''}`,
        binderCookie: (value: string, age: number) =>
            `${binderName}=${value}; Path=${secure ? '/' : '/auth/social/'}; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? '; Secure' : ''}`,
        signupCookie: (value: string, age: number) =>
            `${signupName}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${secure ? '; Secure' : ''}`,
    };
}

const authText = z.string().max(1024);
const roleSchema = z.enum(['admin', 'member']);
const spaceAccessSchema = z.enum(['all', 'selected']);

// --- Public `/auth/*` POST schemas ---

export const desktopStartSchema = z.strictObject({
    state: authText,
});

export const desktopPollSchema = z.strictObject({
    id: authText,
    pollSecret: authText,
    state: authText,
    grant: z.unknown().optional(),
});

export const desktopCancelSchema = z.strictObject({
    id: authText,
    pollSecret: authText,
    state: authText,
});

export const tokenOnlySchema = z.strictObject({
    token: authText,
});

export const invitationRegisterSchema = z.strictObject({
    token: authText,
    name: authText,
    login: authText,
    password: authText,
});

export const registerStartSchema = z.strictObject({
    email: z.string(),
    name: z.string(),
    password: z.string(),
    locale: z.unknown().optional(),
});

export const registerVerifySchema = z.strictObject({
    code: z.string(),
    locale: z.unknown().optional(),
});

export const registerResendSchema = z.strictObject({
    locale: z.unknown().optional(),
});

export const emailLocaleSchema = z.strictObject({
    email: z.string(),
    locale: z.unknown().optional(),
});

export const registerCompleteSchema = z.strictObject({
    token: z.string(),
    name: z.string(),
    password: z.string(),
    locale: z.unknown().optional(),
});

export const resetPasswordSchema = z.strictObject({
    token: z.string(),
    password: z.string(),
    locale: z.unknown().optional(),
});

export const authSetupSchema = z.strictObject({
    token: authText,
    login: authText,
    password: authText,
});

export const socialStartSchema = z.strictObject({
    provider: z.unknown(),
    intent: z.unknown(),
    desktop: z.unknown().optional(),
});

export const socialExchangeSchema = z.strictObject({
    code: z.string(),
});

export const loginSchema = z.strictObject({
    login: authText,
    password: authText,
    locale: z.unknown().optional(),
});

// --- Authenticated `/auth/*` POST schemas ---

const profileAvatarSchema = z.union([
    z.strictObject({ kind: z.enum(['gaze', 'gravatar']) }),
    z.strictObject({ kind: z.literal('upload'), dataUrl: z.string() }),
]);

export const authProfileUpdateSchema = z.strictObject({
    name: z.string().optional(),
    avatar: profileAvatarSchema.optional(),
    preferredLocale: z.unknown().optional(),
});

export const authAiMemberSchema = z.strictObject({
    spaceId: authText,
    profile: z.unknown(),
});

export const authCreateSpaceSchema = z.strictObject({
    teamId: authText,
    name: authText,
    personal: z.boolean().optional(),
});

export const authUpdateSpaceSchema = z.strictObject({
    teamId: authText,
    spaceId: authText,
    name: z.string().optional(),
    archived: z.boolean().optional(),
    targetTeamId: z.string().optional(),
});

export const authPreferencesSchema = z.strictObject({
    values: backendSettingsSchema,
    revision: safeNonNegativeInt,
});

export const authSpaceSettingsSchema = z.strictObject({
    spaceId: authText,
    values: backendSettingsSchema,
    revision: safeNonNegativeInt,
});

export const authPolicySchema = z.strictObject({
    teamId: authText,
    values: backendSettingsSchema,
    revision: safeNonNegativeInt,
});

export const authRequestEmailSchema = z.strictObject({
    email: z.string(),
    password: z.string(),
    locale: z.unknown().optional(),
});

export const authConfirmEmailSchema = z.strictObject({
    token: z.string(),
    locale: z.unknown().optional(),
});

export const authSocialUnlinkSchema = z.strictObject({
    provider: z.unknown(),
});

export const authCreateOrganizationSchema = z.strictObject({
    name: z.string(),
});

export const authAcceptInvitationSchema = z.union([
    z.strictObject({ id: z.string().min(1) }),
    z.strictObject({ token: authText }),
]);

export const authIdSchema = z.strictObject({
    id: authText,
});

export const authIssueInvitationSchema = z.strictObject({
    teamId: z.string(),
    role: roleSchema,
    spaceAccess: spaceAccessSchema,
    spaceIds: z.array(z.string()).max(100).optional(),
    email: z.string().optional(),
    expiresIn: z.number().int().safe().optional(),
});

export const authRevokeInvitationSchema = z.strictObject({
    teamId: authText,
    id: authText,
});

export const authSetMemberSchema = z.strictObject({
    teamId: authText,
    userId: authText,
    membership: z.union([
        z.null(),
        roleSchema,
        z.strictObject({
            role: roleSchema,
            spaceAccess: spaceAccessSchema.optional(),
            spaceIds: z.array(z.string()).max(1000).optional(),
        }),
    ]),
});

export const authDesktopAuthorizeSchema = z.strictObject({
    id: authText,
    state: authText,
    consent: z.boolean().optional(),
    code: z.unknown().optional(),
});

export const authDesktopGrantSchema = z.strictObject({
    id: authText,
    state: authText,
});
