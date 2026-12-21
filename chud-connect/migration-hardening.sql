-- Security hardening migration (2FA code replay protection)
ALTER TABLE users ADD COLUMN totp_last_step INTEGER NOT NULL DEFAULT 0;
