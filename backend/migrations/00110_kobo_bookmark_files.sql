-- +goose Up
-- A Kobo reader's bookmark names a place in the EPUB it was taken in (#587).
-- kobo_epubs is the book's EPUBs as they are, and a bookmark is told back to
-- the reader only while they are what they were when it was kept: a fix, a
-- write-back or a replaced file may have moved what its location names.
-- +goose StatementBegin
CREATE FUNCTION kobo_epubs(book uuid) RETURNS bytea
LANGUAGE sql STABLE AS $$
    SELECT sha256(COALESCE(string_agg(f.sha256, ''::bytea ORDER BY f.id), ''::bytea))
    FROM book_files f
    WHERE f.book_id = book AND f.format = 'epub'
      AND f.trashed_at IS NULL AND f.missing_at IS NULL
$$;
-- +goose StatementEnd

ALTER TABLE kobo_bookmarks ADD COLUMN epubs bytea;
UPDATE kobo_bookmarks SET epubs = kobo_epubs(book_id);
ALTER TABLE kobo_bookmarks ALTER COLUMN epubs SET NOT NULL;

-- +goose Down
ALTER TABLE kobo_bookmarks DROP COLUMN epubs;
DROP FUNCTION kobo_epubs(uuid);
