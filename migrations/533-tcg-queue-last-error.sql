-- Why a queued card didn't list, so the Queue screen can say it (Luke: "I have no transparency into what happened").
ALTER TABLE tcg_list_queue ADD COLUMN IF NOT EXISTS last_error TEXT;
