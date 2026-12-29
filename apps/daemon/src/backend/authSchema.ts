/** Account authentication is separate from native provisioning and machine enrollment. */
export const AUTH_SCHEMA = `
CREATE TABLE account_passwords (userId TEXT PRIMARY KEY REFERENCES users(id), login TEXT UNIQUE NOT NULL, password TEXT NOT NULL);
CREATE TABLE account_links (hash TEXT PRIMARY KEY, userId TEXT UNIQUE NOT NULL REFERENCES users(id), expiresAt INTEGER NOT NULL);
CREATE TABLE browser_sessions (id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, proof TEXT NOT NULL, csrf TEXT NOT NULL, userId TEXT NOT NULL REFERENCES users(id), origin TEXT NOT NULL, expiresAt INTEGER NOT NULL);
CREATE TABLE desktop_authorizations (id TEXT PRIMARY KEY, hash TEXT NOT NULL, state TEXT NOT NULL, expiresAt INTEGER NOT NULL, userId TEXT REFERENCES users(id), code TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, grantHash TEXT, grantUserId TEXT REFERENCES users(id), "deviceName" TEXT, "platform" TEXT);
CREATE TABLE credential_lifecycle (hash TEXT PRIMARY KEY REFERENCES credentials(hash) ON DELETE CASCADE, id TEXT UNIQUE NOT NULL, userId TEXT NOT NULL REFERENCES users(id), expiresAt INTEGER);
CREATE TABLE login_attempts (key TEXT PRIMARY KEY, count INTEGER NOT NULL, until INTEGER NOT NULL);

CREATE INDEX browser_sessions_expiry ON browser_sessions(expiresAt);
CREATE INDEX desktop_authorizations_expiry ON desktop_authorizations(expiresAt);
CREATE INDEX account_links_expiry ON account_links(expiresAt);
CREATE INDEX login_attempts_until ON login_attempts(until);
`;

/**
 * v15: verified emails, emailed one-time links and self-created Organizations. An address is stored only once verified;
 * a pending registration is a `register` link, not an account. `notice` rows carry no usable link and only count mails.
 */
export const ACCOUNT_EMAIL_SCHEMA = `
CREATE TABLE account_emails (userId TEXT PRIMARY KEY REFERENCES users(id), email TEXT UNIQUE NOT NULL, verifiedAt INTEGER NOT NULL);
CREATE TABLE email_links (hash TEXT PRIMARY KEY, purpose TEXT NOT NULL CHECK(purpose IN ('register','email','reset','notice')), email TEXT NOT NULL, userId TEXT REFERENCES users(id), createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL);
CREATE TABLE organization_creators (teamId TEXT PRIMARY KEY REFERENCES teams(id), userId TEXT NOT NULL REFERENCES users(id), createdAt INTEGER NOT NULL);

CREATE INDEX email_links_address ON email_links(email,purpose);
CREATE INDEX email_links_expiry ON email_links(expiresAt);
CREATE INDEX organization_creators_user ON organization_creators(userId);
`;

/**
 * v16: social sign-in. An identity is a provider account (`provider`, `subject`: Google's `sub`, GitHub's numeric id)
 * connected to one account; `email` is what the provider reported last and never replaces `account_emails`. A flow is one
 * provider round trip: its state is stored as a hash and its row is deleted on use. A handoff is the one-time code the
 * callback gives the page to exchange for a session. Both last minutes and are bound to the browser that started them.
 */
export const SOCIAL_SCHEMA = `
CREATE TABLE account_identities (provider TEXT NOT NULL CHECK(provider IN ('google','github')), subject TEXT NOT NULL, userId TEXT NOT NULL REFERENCES users(id), email TEXT, linkedAt INTEGER NOT NULL, lastUsedAt INTEGER, PRIMARY KEY(provider,subject), UNIQUE(provider,userId));
CREATE TABLE social_flows (hash TEXT PRIMARY KEY, provider TEXT NOT NULL CHECK(provider IN ('google','github')), intent TEXT NOT NULL CHECK(intent IN ('sign-in','register','link')), binder TEXT NOT NULL, verifier TEXT NOT NULL, nonce TEXT, userId TEXT REFERENCES users(id), sessionId TEXT, desktopId TEXT, desktopState TEXT, createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL);
CREATE TABLE social_handoffs (hash TEXT PRIMARY KEY, userId TEXT NOT NULL REFERENCES users(id), binder TEXT NOT NULL, expiresAt INTEGER NOT NULL);

CREATE INDEX account_identities_user ON account_identities(userId);
CREATE INDEX social_flows_expiry ON social_flows(expiresAt);
CREATE INDEX social_handoffs_expiry ON social_handoffs(expiresAt);
`;

/** v17: browser-bound pending signup; no account exists before code verification. */
export const SIGNUP_SCHEMA = `
CREATE TABLE pending_signups (binder TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT NOT NULL, password TEXT NOT NULL, code TEXT NOT NULL, expiresAt INTEGER NOT NULL, sentAt INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, sends INTEGER NOT NULL DEFAULT 1);
CREATE INDEX pending_signups_expiry ON pending_signups(expiresAt);
`;

/** v18: durable identity of each account's automatically provisioned organization. */
export const PERSONAL_ORGANIZATION_SCHEMA = `
CREATE TABLE personal_organizations (userId TEXT PRIMARY KEY REFERENCES users(id), teamId TEXT UNIQUE NOT NULL REFERENCES teams(id));
`;

/** v30: canonical Personal Space per account and Space icon storage. */
export const PERSONAL_SPACE_SCHEMA = `
CREATE TABLE IF NOT EXISTS personal_spaces (userId TEXT PRIMARY KEY REFERENCES users(id), spaceId TEXT UNIQUE NOT NULL REFERENCES spaces(id));
`;

export const SPACE_ICON_SCHEMA = `
CREATE TABLE IF NOT EXISTS space_icons (spaceId TEXT PRIMARY KEY REFERENCES spaces(id), icon TEXT NOT NULL, updatedAt INTEGER NOT NULL);
`;

/** v44: organization icon storage. */
export const ORGANIZATION_ICON_SCHEMA = `
CREATE TABLE IF NOT EXISTS organization_icons (teamId TEXT PRIMARY KEY REFERENCES teams(id), icon TEXT NOT NULL, updatedAt INTEGER NOT NULL);
`;
