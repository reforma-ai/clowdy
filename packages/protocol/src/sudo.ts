import { z } from 'zod';

/** How long a verified sudo password may be kept in daemon memory for this run or install session. */
export const SUDO_REMEMBERS = ['once', 'session'] as const;
export type SudoRemember = (typeof SUDO_REMEMBERS)[number];

/** What asked to run a command with sudo: an agent chat or a Clowdy installer operation. */
export interface SudoOrigin {
    kind: 'chat' | 'install';
    id?: string;
    title?: string;
}

/** A pending sudo elevation request shown to the user. Never carries a password. */
export interface SudoApprovalRequest {
    id: string;
    command: string;
    cwd: string;
    /** Local OS account running the daemon (the password belongs to this account). */
    user: string;
    /** Account sudo will run the command as (`root` by default). */
    targetUser: string;
    origin: SudoOrigin;
    remember: SudoRemember[];
    createdAt: number;
    expiresAt: number;
}

export const sudoApprovalAnswerSchema = z.discriminatedUnion('allow', [
    z.strictObject({
        allow: z.literal(false),
    }),
    z.strictObject({
        allow: z.literal(true),
        password: z.string().min(1).max(1024),
        remember: z.enum(SUDO_REMEMBERS),
    }),
]);

export type SudoApprovalAnswer = z.infer<typeof sudoApprovalAnswerSchema>;

/** `error.details.reason` returned on HTTP 403 when `sudo` rejects the submitted password. */
export const SUDO_INVALID_PASSWORD_REASON = 'invalid_password';
