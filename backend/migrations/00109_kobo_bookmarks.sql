-- +goose Up
-- The reading state a Kobo reader last sent for a book (#583), as it sent
-- it: its bookmark's location and its own times. While the place it wrote is
-- still the book's, the reader is told of it in these words, or it takes the
-- server's later time and a bookmark without a location for another device's
-- place and asks to go there. Kept apart from kobo_books, which a reader that
-- syncs from the start is told anew of.
CREATE TABLE kobo_bookmarks (
    device_id   uuid NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
    book_id     uuid NOT NULL REFERENCES books (id) ON DELETE CASCADE,
    -- reading_progress.updated_at of the place this state wrote.
    progress_at timestamptz NOT NULL,
    state       jsonb NOT NULL,
    PRIMARY KEY (device_id, book_id)
);

-- +goose Down
DROP TABLE kobo_bookmarks;
