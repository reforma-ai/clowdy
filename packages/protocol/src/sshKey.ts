import { z } from 'zod';

/**
 * The SSH key of the account the daemon runs as, which git signs in with on a server that no CLI of ours covers (Bitbucket, Codeberg, a private server). Only its public half ever leaves the
 * machine.
 */
export interface SshPublicKey {
    /** One line, as a site takes it: `ssh-ed25519 AAAA... name`. */
    publicKey: string;
    /** The private key's file as the person reads it: `~/.ssh/id_ed25519`. */
    path: string;
    /** The key has a passphrase, so git can use it only while an SSH agent holds it. */
    locked?: true;
    /** This daemon can replace this key after the user confirms. */
    canRotate?: true;
}

/** A server that takes keys of one type only asks for it: Azure DevOps takes RSA. Without a type it is the key git prefers. */
export const SSH_KEY_TYPES = ['rsa'] as const;
export type SshKeyType = (typeof SSH_KEY_TYPES)[number];

/** The body of `POST /v1/ssh-key`, and the query of `GET /v1/ssh-key`. */
export interface SshKeyRequest {
    type?: SshKeyType;
}

/** The answer of `GET /v1/ssh-key` and `POST /v1/ssh-key`. */
export interface SshKeySetup {
    /** `ssh-keygen` is on this machine, so a key can be created and read. */
    installed: boolean;
    /** Absent: there is no key yet, or none of the type that was asked for. */
    key?: SshPublicKey;
}

/** Replace only the key that was shown when the user confirmed. */
export const sshKeyRotationSchema = z.strictObject({
    type: z.enum(SSH_KEY_TYPES).optional(),
    path: z.string().min(1).max(128),
    publicKey: z.string().min(1).max(16384),
});
export type SshKeyRotation = z.infer<typeof sshKeyRotationSchema>;
