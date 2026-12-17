ALTER TABLE telegram_chats ADD COLUMN subscription_draft TEXT NOT NULL DEFAULT '{}' CHECK (json_type(subscription_draft) = 'object');
ALTER TABLE telegram_chats ADD COLUMN subscription_revision INTEGER NOT NULL DEFAULT 0;
