-- +goose Up
-- Uploading into an external library (#577): off unless an administrator
-- opens the folder for it. The rule that only a writable external library
-- may have it on is the service's, so turning writable off later only
-- stops the uploads, without clearing the switch.
ALTER TABLE libraries ADD COLUMN upload_enabled boolean NOT NULL DEFAULT false;

-- +goose Down
ALTER TABLE libraries DROP COLUMN upload_enabled;
