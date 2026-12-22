-- Internal notes for staff get their own role, 'note', so the guest's chat
-- never shows them. Earlier "no matching operator" notes were saved as guest
-- messages and appeared in the guest's chat; move those over too.
UPDATE messages SET role = 'note'
WHERE role = 'guest'
  AND tier = 'needs_approval'
  AND content_original LIKE 'Guest asked about activities with no matching operator on file:%';
