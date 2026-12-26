ALTER TABLE oauth_grants ADD COLUMN managed_key_id TEXT REFERENCES managed_agent_keys(id);
ALTER TABLE oauth_grants ADD COLUMN managed_key_pepper_tag TEXT;
ALTER TABLE oauth_grants ADD COLUMN revoked_at TEXT;
CREATE INDEX oauth_grants_managed_key_idx ON oauth_grants(managed_key_id);
