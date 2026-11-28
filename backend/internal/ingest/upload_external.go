package ingest

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/praetorianer777/gotome/backend/internal/catalog"
	"github.com/praetorianer777/gotome/backend/internal/db/sqlc"
	"github.com/praetorianer777/gotome/backend/internal/library"
	"github.com/praetorianer777/gotome/backend/internal/organise"
)

// stagedReadLimit bounds how long the staged file is read for its place.
const stagedReadLimit = 2 * time.Minute

// stagedLayout is where the library's pattern puts an uploaded file, read
// from what the file says about itself. A file that cannot be read, or says
// no title, goes under its own cleaned name at the library's root: a pattern
// rendered from nothing would file it under "Untitled".
func stagedLayout(ctx context.Context, lib library.Library, staged, stem, format string) organise.Layout {
	byName := organise.Layout{Stem: organise.Segment(stem, organise.MaxNameBytes), Tail: "." + format}
	if byName.Stem == "" {
		byName.Stem = "_"
	}
	extract, ok := extractors[format]
	if !ok {
		return byName
	}
	pattern, err := organise.Parse(lib.OrganisePattern)
	if err != nil {
		return byName
	}
	ctx, cancel := context.WithTimeout(ctx, stagedReadLimit)
	defer cancel()
	got, err := safely(ctx, format, extract, staged)
	if err != nil || strings.TrimSpace(got.Metadata.Title) == "" {
		return byName
	}
	m := got.Metadata
	author, authorSort := "", ""
	for _, c := range m.Contributors {
		if c.Role == catalog.RoleAuthor || c.Role == "" {
			author, authorSort = c.Name, c.SortName
			break
		}
	}
	if authorSort == "" && author != "" {
		authorSort = catalog.SortName(author)
	}
	year := ""
	if len(m.Published) >= 4 && strings.Trim(m.Published[:4], "0123456789") == "" {
		year = m.Published[:4]
	}
	return pattern.Layout(organiseValues(author, authorSort, m.Title, m.Series, m.SeriesIndex, m.Language, year, format))
}

// freeLayoutPath is the first path of the layout that no record holds, even a
// trashed or missing file's, and nothing lies at on disk.
func freeLayoutPath(ctx context.Context, q *sqlc.Queries, lib library.Library, layout organise.Layout) (string, error) {
	for n := 1; n <= maxNameTries; n++ {
		rel, ok := layout.Rel(n)
		if !ok {
			break
		}
		taken, err := q.ListTakenPaths(ctx, sqlc.ListTakenPathsParams{LibraryID: lib.ID, Paths: []string{rel}})
		if err != nil {
			return "", err
		}
		if len(taken) > 0 {
			continue
		}
		_, err = os.Lstat(filepath.Join(lib.RootPath, filepath.FromSlash(rel)))
		if errors.Is(err, os.ErrNotExist) {
			return rel, nil
		}
		if err != nil {
			return "", err
		}
	}
	return "", fmt.Errorf("no free name for %s in the library", layout.Stem+layout.Tail)
}

// mkdirTracked makes dir and the folders above it that are missing, and
// returns those it made, outermost first, so that a failed upload can take
// them out again.
func mkdirTracked(dir string) ([]string, error) {
	var missing []string
	for d := dir; ; d = filepath.Dir(d) {
		if _, err := os.Lstat(d); err == nil || filepath.Dir(d) == d {
			break
		}
		missing = append([]string{d}, missing...)
	}
	for i, d := range missing {
		if err := os.Mkdir(d, 0o755); err != nil && !errors.Is(err, os.ErrExist) {
			removeFolders(missing[:i])
			return nil, err
		}
	}
	return missing, nil
}

// removeFolders removes empty folders, innermost first; one that is not
// empty stays.
func removeFolders(made []string) {
	for i := len(made) - 1; i >= 0; i-- {
		_ = os.Remove(made[i])
	}
}
