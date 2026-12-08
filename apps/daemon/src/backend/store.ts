import { Database } from 'bun:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import type {
    BackendCredential,
    BackendMembership,
    BackendPrincipal,
    BackendSpace,
    BackendTeam,
    BackendUser,
} from '@clowdy/protocol';

const id = () => crypto.randomUUID();
const digest = (token: string) => createHash('sha256').update(token).digest('hex');
export class BackendError extends Error {
    constructor(public readonly code: 'unauthorized' | 'forbidden' | 'invalid' | 'not_found') {
        super(code);
    }
}
export interface BackendBootstrap {
    admin: BackendCredential;
    client: BackendCredential;
    user: BackendUser;
    team: BackendTeam;
}

const nameOf = (name: string) => {
    if (typeof name !== 'string' || !name.trim() || name.length > 200) throw new BackendError('invalid');
    return name.trim();
};

/** A new database, deliberately unrelated to the execution daemon's database. */
export class BackendStore {
    readonly db: Database;
    readonly backendId: string;
    constructor(directory: string) {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        chmodSync(directory, 0o700);
        this.db = new Database(join(directory, 'backend.sqlite'), { create: true });
        this.db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
            CREATE TABLE IF NOT EXISTS identity (id TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS teams (id TEXT PRIMARY KEY, name TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS memberships (teamId TEXT REFERENCES teams(id), userId TEXT REFERENCES users(id), role TEXT NOT NULL CHECK(role IN ('admin','member')), PRIMARY KEY(teamId,userId));
            CREATE TABLE IF NOT EXISTS spaces (id TEXT PRIMARY KEY, teamId TEXT NOT NULL REFERENCES teams(id), name TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS credentials (hash TEXT PRIMARY KEY, principal TEXT NOT NULL);
        `);
        this.backendId = this.db
            .transaction(() => {
                const existing = this.db.query('SELECT id FROM identity').get() as { id: string } | null;
                if (existing) return existing.id;
                const backendId = id();
                this.db.run('INSERT INTO identity VALUES (?)', [backendId]);
                return backendId;
            })
            .immediate();
    }
    bootstrap(persist?: (bootstrap: BackendBootstrap) => void): BackendBootstrap | null {
        return this.db
            .transaction(() => {
                if (this.db.query('SELECT id FROM users LIMIT 1').get()) return null;
                const admin = this.issue({ backendId: this.backendId, kind: 'admin' });
                const user = this.createUser(admin.principal, 'Local user');
                const team = this.createTeam(admin.principal, 'Personal');
                this.setMembership(admin.principal, team.id, user.user.id, 'admin');
                const bootstrap = { admin, client: user.credential, user: user.user, team };
                // Persist the local bearer credentials before committing identities. A failed write
                // rolls back bootstrap, so startup can retry without losing administrative access.
                persist?.(bootstrap);
                return bootstrap;
            })
            .immediate();
    }
    private issue(principal: BackendPrincipal): BackendCredential {
        const token = randomBytes(32).toString('base64url');
        this.db.run('INSERT INTO credentials VALUES (?,?)', [digest(token), JSON.stringify(principal)]);
        return { token, principal };
    }
    authenticate(token: string): BackendPrincipal {
        const row = this.db.query('SELECT principal FROM credentials WHERE hash=?').get(digest(token)) as {
            principal: string;
        } | null;
        if (!row) throw new BackendError('unauthorized');
        return JSON.parse(row.principal);
    }
    assertAdmin(actor: BackendPrincipal): void {
        if (actor.backendId !== this.backendId || actor.kind !== 'admin') throw new BackendError('forbidden');
    }
    createUser(actor: BackendPrincipal, name: string): { user: BackendUser; credential: BackendCredential } {
        this.assertAdmin(actor);
        return this.db.transaction(() => {
            const user = { id: id(), name: nameOf(name) };
            this.db.run('INSERT INTO users VALUES (?,?)', [user.id, user.name]);
            return { user, credential: this.issue({ backendId: this.backendId, kind: 'client', userId: user.id }) };
        })();
    }
    createTeam(actor: BackendPrincipal, name: string): BackendTeam {
        this.assertAdmin(actor);
        const team = { id: id(), name: nameOf(name) };
        this.db.run('INSERT INTO teams VALUES (?,?)', [team.id, team.name]);
        return team;
    }
    setMembership(actor: BackendPrincipal, teamId: string, userId: string, role: 'admin' | 'member' | null): void {
        this.assertAdmin(actor);
        if (
            !this.db.query('SELECT id FROM users WHERE id=?').get(userId) ||
            !this.db.query('SELECT id FROM teams WHERE id=?').get(teamId)
        )
            throw new BackendError('not_found');
        if (role === null) this.db.run('DELETE FROM memberships WHERE teamId=? AND userId=?', [teamId, userId]);
        else {
            if (role !== 'admin' && role !== 'member') throw new BackendError('invalid');
            this.db.run(
                'INSERT INTO memberships VALUES (?,?,?) ON CONFLICT(teamId,userId) DO UPDATE SET role=excluded.role',
                [teamId, userId, role]
            );
        }
    }
    assertTeam(actor: BackendPrincipal, teamId: string): void {
        if (
            actor.backendId !== this.backendId ||
            actor.kind !== 'client' ||
            !this.db.query('SELECT 1 FROM memberships WHERE teamId=? AND userId=?').get(teamId, actor.userId)
        )
            throw new BackendError('forbidden');
    }
    users(actor: BackendPrincipal, teamId?: string): BackendUser[] {
        if (teamId) {
            this.assertTeam(actor, teamId);
            return this.db
                .query(
                    'SELECT users.* FROM users JOIN memberships ON users.id=memberships.userId WHERE teamId=? ORDER BY users.id'
                )
                .all(teamId) as BackendUser[];
        }
        this.assertAdmin(actor);
        return this.db.query('SELECT * FROM users ORDER BY id').all() as BackendUser[];
    }
    teams(actor: BackendPrincipal): BackendTeam[] {
        this.assertAdmin(actor);
        return this.db.query('SELECT * FROM teams ORDER BY id').all() as BackendTeam[];
    }
    memberships(actor: BackendPrincipal, teamId: string): BackendMembership[] {
        this.assertAdmin(actor);
        return this.db.query('SELECT * FROM memberships WHERE teamId=?').all(teamId) as BackendMembership[];
    }
    createSpace(actor: BackendPrincipal, teamId: string, name: string): BackendSpace {
        this.assertTeam(actor, teamId);
        const space = { id: id(), teamId, name: nameOf(name) };
        this.db.run('INSERT INTO spaces VALUES (?,?,?)', [space.id, teamId, space.name]);
        return space;
    }
    space(actor: BackendPrincipal, spaceId: string): BackendSpace {
        const space = this.db.query('SELECT * FROM spaces WHERE id=?').get(spaceId) as BackendSpace | null;
        if (!space) throw new BackendError('not_found');
        this.assertTeam(actor, space.teamId);
        return space;
    }
    close(): void {
        this.db.close();
    }
}
