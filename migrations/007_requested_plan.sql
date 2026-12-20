-- The paid plan a hotel asked for. Their active plan changes only after payment
-- is confirmed (npm run set-plan), never from the browser.
ALTER TABLE hotels ADD COLUMN IF NOT EXISTS requested_plan TEXT;
