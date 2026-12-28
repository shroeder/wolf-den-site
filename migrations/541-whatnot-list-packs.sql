-- "List every pack" asked for from outside the app: the 5-minute job puts them in the first upcoming show whose title contains this.
ALTER TABLE whatnot_sync ADD COLUMN IF NOT EXISTS packs_for TEXT;
ALTER TABLE whatnot_sync ADD COLUMN IF NOT EXISTS packs_result JSONB;
