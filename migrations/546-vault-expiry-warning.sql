-- The "your card sells back in 2 days" email, sent once per card (src/lib/marketplace/vault.js, warnExpiringVaultCards).
-- No deadline already shown to a member is changed here: the 7-day rule is stamped on cards kept from now on.
ALTER TABLE mkt_vault_card ADD COLUMN IF NOT EXISTS expiry_warned_at TIMESTAMPTZ;
