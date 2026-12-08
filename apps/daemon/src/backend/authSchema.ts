/** Account authentication is separate from native provisioning and machine enrollment. */
export const AUTH_SCHEMA = `
CREATE TABLE account_passwords (userId TEXT PRIMARY KEY REFERENCES users(id), login TEXT UNIQUE NOT NULL, password TEXT NOT NULL);
CREATE TABLE account_links (hash TEXT PRIMARY KEY, userId TEXT UNIQUE NOT NULL REFERENCES users(id), expiresAt INTEGER NOT NULL);
CREATE TABLE browser_sessions (id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, proof TEXT NOT NULL, csrf TEXT NOT NULL, userId TEXT NOT NULL REFERENCES users(id), origin TEXT NOT NULL, expiresAt INTEGER NOT NULL);
CREATE TABLE desktop_authorizations (id TEXT PRIMARY KEY, hash TEXT NOT NULL, state TEXT NOT NULL, expiresAt INTEGER NOT NULL, userId TEXT REFERENCES users(id), code TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0);
CREATE TABLE credential_lifecycle (hash TEXT PRIMARY KEY REFERENCES credentials(hash) ON DELETE CASCADE, id TEXT UNIQUE NOT NULL, userId TEXT NOT NULL REFERENCES users(id), expiresAt INTEGER);
CREATE TABLE login_attempts (key TEXT PRIMARY KEY, count INTEGER NOT NULL, until INTEGER NOT NULL);

CREATE INDEX browser_sessions_expiry ON browser_sessions(expiresAt);
CREATE INDEX desktop_authorizations_expiry ON desktop_authorizations(expiresAt);
CREATE INDEX account_links_expiry ON account_links(expiresAt);
CREATE INDEX login_attempts_until ON login_attempts(until);
`;
