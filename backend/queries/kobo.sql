-- name: ListKoboLibrary :many
-- The books of the device's deliveries, sent and waiting, that its user still
-- sees and that have an EPUB on disk, with when their details last changed
-- and the user's place in them.
SELECT b.id, b.updated_at, p.updated_at AS progress_at, p.client_id AS progress_client
FROM deliveries dl
JOIN books b ON b.id = dl.book_id
LEFT JOIN reading_progress p ON p.book_id = b.id AND p.user_id = sqlc.arg(viewer)::uuid AND p.medium = 'ebook'
WHERE dl.device_id = sqlc.arg(device_id)
  AND b.deleted_at IS NULL AND NOT b.placeholder
  AND b.library_id IN (SELECT * FROM visible_library_ids(sqlc.arg(viewer)::uuid, sqlc.arg(sees_all)::boolean)) AND (b.age_rating IS NULL OR b.age_rating <= (SELECT age_limit(sqlc.arg(viewer)::uuid, sqlc.arg(sees_all)::boolean)))
  AND EXISTS (SELECT 1 FROM book_files f
              WHERE f.book_id = b.id AND f.format = 'epub'
                AND f.trashed_at IS NULL AND f.missing_at IS NULL)
ORDER BY dl.queued_at, b.id;

-- name: ListKoboBooks :many
SELECT book_id, synced_at, progress_at FROM kobo_books WHERE device_id = $1;

-- name: PutKoboBook :exec
INSERT INTO kobo_books (device_id, book_id, synced_at, progress_at)
VALUES ($1, $2, $3, $4)
ON CONFLICT (device_id, book_id) DO UPDATE
SET synced_at = EXCLUDED.synced_at, progress_at = EXCLUDED.progress_at;

-- name: DropKoboBook :exec
DELETE FROM kobo_books WHERE device_id = $1 AND book_id = $2;

-- name: ForgetKoboBooks :exec
-- A reader that syncs from the start, after a reset, is told everything again.
DELETE FROM kobo_books WHERE device_id = $1;

-- name: SetKoboProgressSeen :exec
-- The reader's own place is one it need not be told of.
UPDATE kobo_books SET progress_at = $3 WHERE device_id = $1 AND book_id = $2;

-- name: SeedKoboReadingTime :exec
INSERT INTO kobo_reading_time (device_id, book_id, minutes) VALUES ($1, $2, 0)
ON CONFLICT (device_id, book_id) DO NOTHING;

-- name: LockKoboReadingTime :one
SELECT minutes FROM kobo_reading_time WHERE device_id = $1 AND book_id = $2 FOR UPDATE;

-- name: SetKoboReadingTime :exec
UPDATE kobo_reading_time SET minutes = $3 WHERE device_id = $1 AND book_id = $2;

-- name: ListKoboTags :many
SELECT tag_id, name, book_ids FROM kobo_tags WHERE device_id = $1;

-- name: PutKoboTag :exec
INSERT INTO kobo_tags (device_id, tag_id, name, book_ids)
VALUES ($1, $2, $3, $4)
ON CONFLICT (device_id, tag_id) DO UPDATE
SET name = EXCLUDED.name, book_ids = EXCLUDED.book_ids, synced_at = now();

-- name: DropKoboTag :exec
DELETE FROM kobo_tags WHERE device_id = $1 AND tag_id = $2;

-- name: ForgetKoboTags :exec
DELETE FROM kobo_tags WHERE device_id = $1;

-- name: PutKoboBookmark :exec
INSERT INTO kobo_bookmarks (device_id, book_id, progress_at, state, epubs)
VALUES ($1, $2, $3, $4, kobo_epubs($2))
ON CONFLICT (device_id, book_id) DO UPDATE
SET progress_at = EXCLUDED.progress_at, state = EXCLUDED.state, epubs = EXCLUDED.epubs;

-- name: GetKoboBookmark :one
-- A bookmark kept with other EPUBs than the book has now is not given.
SELECT progress_at, state FROM kobo_bookmarks
WHERE device_id = $1 AND book_id = $2 AND epubs = kobo_epubs($2);
