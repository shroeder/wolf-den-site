-- Packs to take off Whatnot, asked for from outside the app: { "<variation id>": true if they go back in Square's count, false if there are none }.
ALTER TABLE whatnot_sync ADD COLUMN IF NOT EXISTS packs_drop JSONB;
