/** Who the commits made on a machine are by: what git writes into them as `Name <email>`. */
export interface GitIdentity {
    name: string;
    email: string;
}

/**
 * Where a machine's identity comes from. `git` is what git itself has there, which always wins. Without it Clowdy fills in the connected GitHub account (`github`), whose noreply address links the
 * commits to it and gives no real address away, else the Clowdy account the machine belongs to (`clowdy`).
 */
export type GitIdentitySource = 'git' | 'github' | 'clowdy';

/** The answer of `GET /v1/git-identity` and `POST /v1/git-identity`. Both fields are absent when nobody is known, so git refuses to commit. */
export interface GitIdentitySetup {
    identity?: GitIdentity;
    source?: GitIdentitySource;
}
