import { Database } from 'bun:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { CHAT_SCHEMA } from './chatSchema';
import { MACHINE_SCHEMA } from './machineSchema';
import { TASK_SCHEMA } from './taskSchema';

import type {
    BackendCredential,
    BackendMembership,
    BackendPrincipal,
    BackendSpace,
    BackendTeam,
    BackendUser,
} from '@clowdy/protocol';

/** Raised when a table changes; an older database is refused rather than migrated. */
const SCHEMA_VERSION = 9;
const id = () => crypto.randomUUID();
export const digest = (token: string) => createHash('sha256').update(token).digest('hex');
export type BackendErrorCode = 'unauthorized' | 'forbidden' | 'invalid' | 'not_found' | 'conflict';
export class BackendError extends Error {
    constructor(
        public readonly code: BackendErrorCode,
        /** Safe to show to the caller; never contains credentials. */
        public readonly detail?: string
    ) {
        super(detail ?? code);
    }
}
export interface BackendBootstrap {
    admin: BackendCredential;
    client: BackendCredential;
    user: BackendUser;
    team: BackendTeam;
}

export const nameOf = (name: string) => {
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
        this.db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
        // No migration of earlier layouts: a database from before the current schema is refused, not converted.
        const version = (this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version;
        const existing = this.db.query("SELECT 1 FROM sqlite_master WHERE name='identity'").get();
        if (existing && version !== SCHEMA_VERSION)
            throw new Error(
                'The backend database was made by an earlier version; start the backend on an empty directory'
            );
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS identity (id TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS teams (id TEXT PRIMARY KEY, name TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS memberships (teamId TEXT REFERENCES teams(id), userId TEXT REFERENCES users(id), role TEXT NOT NULL CHECK(role IN ('admin','member')), PRIMARY KEY(teamId,userId));
            CREATE TABLE IF NOT EXISTS spaces (id TEXT PRIMARY KEY, teamId TEXT NOT NULL REFERENCES teams(id), name TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS credentials (hash TEXT PRIMARY KEY, principal TEXT NOT NULL);
        `);
        this.db.exec(MACHINE_SCHEMA);
        this.db.exec(TASK_SCHEMA);
        const taskColumns = this.db.query('PRAGMA table_info(tasks)').all() as { name: string }[];
        if (!taskColumns.some(column => column.name === 'priority'))
            this.db.exec(
                "ALTER TABLE tasks ADD COLUMN priority TEXT CHECK(priority IN ('urgent','high','medium','low'))"
            );
        if (!taskColumns.some(column => column.name === 'estimate'))
            this.db.exec("ALTER TABLE tasks ADD COLUMN estimate TEXT CHECK(estimate IN ('xs','s','m','l','xl'))");
        this.db.exec(CHAT_SCHEMA);
        this.db.exec(
            'CREATE TABLE IF NOT EXISTS scoped_settings (scope TEXT NOT NULL, subjectId TEXT NOT NULL, value TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(scope, subjectId))'
        );
        this.db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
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
    issue(principal: BackendPrincipal): BackendCredential {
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
        if (role === null)
            this.db
                .transaction(() => {
                    this.db.run('DELETE FROM memberships WHERE teamId=? AND userId=?', [teamId, userId]);
                    // The user's machines lose the team's Spaces with the membership: their live claims would block the tasks for good.
                    this.db.run(
                        `UPDATE task_claims SET state='released', reason='Machine access revoked', updatedAt=? WHERE state IN ('pending','accepted')
                    AND machineId IN (SELECT id FROM machines WHERE ownerUserId=?)
                    AND taskId IN (SELECT tasks.id FROM tasks JOIN spaces ON spaces.id=tasks.spaceId WHERE spaces.teamId=?)`,
                        [Date.now(), userId, teamId]
                    );
                    this.db.run(
                        'UPDATE task_spaces SET revision=revision+1 WHERE spaceId IN (SELECT id FROM spaces WHERE teamId=?)',
                        [teamId]
                    );
                    // The user's machines stop being shared with the team, and the user loses the team's machines.
                    this.db.run('UPDATE machines SET teamId=NULL, restricted=0 WHERE ownerUserId=? AND teamId=?', [
                        userId,
                        teamId,
                    ]);
                    this.db.run(
                        'DELETE FROM machine_users WHERE userId=? AND machineId IN (SELECT id FROM machines WHERE teamId=?)',
                        [userId, teamId]
                    );
                })
                .immediate();
        else {
            if (role !== 'admin' && role !== 'member') throw new BackendError('invalid');
            this.db
                .transaction(() => {
                    this.db.run(
                        'INSERT INTO memberships VALUES (?,?,?) ON CONFLICT(teamId,userId) DO UPDATE SET role=excluded.role',
                        [teamId, userId, role]
                    );
                    this.db.run(
                        'UPDATE task_spaces SET revision=revision+1 WHERE spaceId IN (SELECT id FROM spaces WHERE teamId=?)',
                        [teamId]
                    );
                })
                .immediate();
        }
    }
    isMember(teamId: string, userId: string): boolean {
        return !!this.db.query('SELECT 1 FROM memberships WHERE teamId=? AND userId=?').get(teamId, userId);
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
        if (actor.backendId !== this.backendId) throw new BackendError('forbidden');
        if (actor.kind === 'admin') return this.db.query('SELECT * FROM teams ORDER BY id').all() as BackendTeam[];
        if (actor.kind !== 'client') throw new BackendError('forbidden');
        return this.db
            .query(
                'SELECT teams.* FROM teams JOIN memberships ON memberships.teamId=teams.id WHERE memberships.userId=? ORDER BY teams.id'
            )
            .all(actor.userId) as BackendTeam[];
    }
    memberships(actor: BackendPrincipal, teamId: string): BackendMembership[] {
        this.assertAdmin(actor);
        return this.db.query('SELECT * FROM memberships WHERE teamId=?').all(teamId) as BackendMembership[];
    }
    /** The Space a client member or a granted worker may use; a worker acts for its owner, who must still be a member. */
    spaceFor(
        actor: BackendPrincipal,
        spaceId: string
    ): { space: BackendSpace; machine?: { id: string; ownerUserId: string } } {
        const space = this.db.query('SELECT * FROM spaces WHERE id=?').get(spaceId) as BackendSpace | null;
        if (!space) throw new BackendError('not_found');
        if (actor.backendId !== this.backendId) throw new BackendError('forbidden');
        if (actor.kind === 'client') {
            this.assertTeam(actor, space.teamId);
            return { space };
        }
        if (actor.kind !== 'worker') throw new BackendError('forbidden');
        const machine = this.db
            .query(
                `SELECT machines.id, machines.ownerUserId FROM machines
                JOIN machine_grants ON machine_grants.machineId=machines.id AND machine_grants.spaceId=?
                JOIN memberships ON memberships.userId=machines.ownerUserId AND memberships.teamId=?
                WHERE machines.id=? AND machines.revokedAt IS NULL`
            )
            .get(spaceId, space.teamId, actor.machineId) as { id: string; ownerUserId: string } | null;
        if (!machine) throw new BackendError('forbidden');
        return { space, machine };
    }
    /** Spaces of the client's current teams. */
    spaces(actor: BackendPrincipal): BackendSpace[] {
        if (actor.backendId !== this.backendId || actor.kind !== 'client') throw new BackendError('forbidden');
        return this.db
            .query(
                'SELECT spaces.* FROM spaces JOIN memberships ON memberships.teamId=spaces.teamId WHERE memberships.userId=? ORDER BY spaces.id'
            )
            .all(actor.userId) as BackendSpace[];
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
