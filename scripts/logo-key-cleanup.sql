-- One-off cleanup for audit #4 (Space.logoKey was a client-chosen raw storage key).
-- Finds spaces whose logoKey points at a blob that belongs to something else
-- (a file, a version, a thumbnail, an avatar, another space's logo) and clears it.
-- Only the column is cleared: the blob belongs to its real owner, never delete it.
--
-- Run: psql "$DATABASE_URL" -f scripts/logo-key-cleanup.sql
-- It prints the matches, clears them, and prints the count. Wrapped in a
-- transaction; change COMMIT to ROLLBACK for a dry run.

BEGIN;

CREATE TEMP TABLE bad_logo ON COMMIT DROP AS
SELECT s.id, s.name, s."ownerId", s."logoKey"
FROM "Space" s
WHERE s."logoKey" IS NOT NULL AND (
     EXISTS (SELECT 1 FROM "File" f        WHERE f."storageKey" = s."logoKey" OR f."thumbnailKey" = s."logoKey")
  OR EXISTS (SELECT 1 FROM "FileVersion" v WHERE v."storageKey" = s."logoKey")
  OR EXISTS (SELECT 1 FROM "Folder" d      WHERE d."thumbnailKey" = s."logoKey")
  OR EXISTS (SELECT 1 FROM "User" u        WHERE u."avatarKey" = s."logoKey")
  OR EXISTS (SELECT 1 FROM "Space" o       WHERE o.id <> s.id AND o."logoKey" = s."logoKey")
);

SELECT * FROM bad_logo;
UPDATE "Space" SET "logoKey" = NULL WHERE id IN (SELECT id FROM bad_logo);
SELECT count(*) AS cleared FROM bad_logo;

COMMIT;
