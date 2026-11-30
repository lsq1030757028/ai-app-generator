CREATE TABLE IF NOT EXISTS recruiter_invite_sessions (
  token TEXT PRIMARY KEY REFERENCES invite_sessions(token) ON DELETE CASCADE
);
