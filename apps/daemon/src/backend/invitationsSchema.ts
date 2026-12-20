export const INVITATION_SCHEMA = `
CREATE TABLE invitations (id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, teamId TEXT NOT NULL REFERENCES teams(id), role TEXT NOT NULL CHECK(role IN ('admin','member')), spaceAccess TEXT NOT NULL CHECK(spaceAccess IN ('all','selected')), spaceIds TEXT NOT NULL, expiresAt INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','accepted','revoked','expired')), acceptedUserId TEXT REFERENCES users(id), issuer TEXT);
CREATE INDEX invitations_organization ON invitations(teamId);
CREATE INDEX invitations_expiry ON invitations(state,expiresAt);
`;

export const INVITATION_TARGET_SCHEMA = `
CREATE TABLE invitation_targets (invitationId TEXT PRIMARY KEY REFERENCES invitations(id), email TEXT NOT NULL, userId TEXT REFERENCES users(id));
CREATE INDEX invitation_targets_email ON invitation_targets(email);
CREATE INDEX invitation_targets_user ON invitation_targets(userId);
`;

export const INVITATION_TARGET_IF_NOT_EXISTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS invitation_targets (invitationId TEXT PRIMARY KEY REFERENCES invitations(id), email TEXT NOT NULL, userId TEXT REFERENCES users(id));
CREATE INDEX IF NOT EXISTS invitation_targets_email ON invitation_targets(email);
CREATE INDEX IF NOT EXISTS invitation_targets_user ON invitation_targets(userId);
`;
