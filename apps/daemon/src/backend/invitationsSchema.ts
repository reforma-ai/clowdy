export const INVITATION_SCHEMA = `
CREATE TABLE invitations (id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, teamId TEXT NOT NULL REFERENCES teams(id), role TEXT NOT NULL CHECK(role IN ('admin','member')), spaceAccess TEXT NOT NULL CHECK(spaceAccess IN ('all','selected')), spaceIds TEXT NOT NULL, expiresAt INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','accepted','revoked','expired')), acceptedUserId TEXT REFERENCES users(id), issuer TEXT);
CREATE INDEX invitations_organization ON invitations(teamId);
CREATE INDEX invitations_expiry ON invitations(state,expiresAt);
`;
