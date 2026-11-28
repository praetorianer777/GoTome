//go:build integration

package test

import (
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func emmaBytes(t *testing.T) []byte {
	t.Helper()
	path := filepath.Join(t.TempDir(), "any.epub")
	writeEPUB(t, path, emmaMetadata, nil, "Emma Woodhouse, handsome, clever, and rich.")
	content, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return content
}

func (a *app) patchLibrary(admin *http.Client, lib string, changes map[string]any) {
	a.t.Helper()
	status, body, _ := a.call(admin, http.MethodPatch, "/libraries/"+lib, changes)
	if status != 200 {
		a.t.Fatalf("change %s: %d %v", lib, status, body)
	}
}

func TestUploadsIntoAnExternalLibraryFollowTheSwitchAndThePattern(t *testing.T) {
	t.Parallel()
	a := newApp(t)
	admin, _ := a.signedIn("admin", "admin")
	folder := t.TempDir()
	a.putFile(folder, "old/keep.pdf", "%PDF-1.4 keep")
	lib := a.externalLibrary(admin, "Archive", "shared", folder)
	a.scanNow(lib)
	emma := emmaBytes(t)

	if status, body := a.upload(admin, lib, "Emma.epub", emma); status != 409 {
		t.Errorf("read-only: %d %v", status, body)
	}
	if status, body, _ := a.call(admin, http.MethodPatch, "/libraries/"+lib, map[string]any{"uploadEnabled": true}); status != 422 || fieldError(body, "uploadEnabled") == "" {
		t.Errorf("the switch on a library that is not writable: %d %v", status, body)
	}
	a.patchLibrary(admin, lib, map[string]any{"writable": true})
	if status, body := a.upload(admin, lib, "Emma.epub", emma); status != 409 {
		t.Errorf("writable but the switch off: %d %v", status, body)
	}
	a.patchLibrary(admin, lib, map[string]any{"uploadEnabled": true, "organisePattern": "{author}/{title}.{ext}"})

	status, body := a.upload(admin, lib, "whatever name.epub", emma)
	if status != 200 || body["outcome"] != "added" || body["libraryId"] != lib {
		t.Fatalf("upload: %d %v", status, body)
	}
	files := libraryFiles(t, folder)
	if want := []string{"Jane Austen/Emma.epub", "old/keep.pdf"}; !slices.Equal(files, want) {
		t.Fatalf("the folder holds %v, want %v", files, want)
	}
	got := a.shelfFiles()["Jane Austen/Emma.epub"]
	if got.ID.String() != body["fileId"] || got.BookID.String() != body["bookId"] {
		t.Errorf("the record %+v does not match the answer %v", got, body)
	}

	status, body = a.upload(admin, lib, "again.epub", emma)
	if status != 200 || body["outcome"] != "duplicate" {
		t.Errorf("the same bytes: %d %v", status, body)
	}
	if files := libraryFiles(t, folder); len(files) != 2 {
		t.Errorf("a duplicate stored %v", files)
	}

	other := append(slices.Clone(emma), 0)
	if status, body = a.upload(admin, lib, "again.epub", other); status != 200 || body["outcome"] != "added" {
		t.Fatalf("a second file: %d %v", status, body)
	}
	if _, ok := a.shelfFiles()["Jane Austen/Emma (2).epub"]; !ok {
		t.Errorf("no collision number: %v", libraryFiles(t, folder))
	}

	a.scanNow(lib)
	if n := len(a.shelfFiles()); n != 3 {
		t.Errorf("a scan after the uploads leaves %d records, want 3", n)
	}

	a.patchLibrary(admin, lib, map[string]any{"writable": false})
	if status, body := a.upload(admin, lib, "x.epub", append(slices.Clone(emma), 1)); status != 409 {
		t.Errorf("after writable went off: %d %v", status, body)
	}
}

func TestAnUploadWithoutATitleLandsUnderItsFileName(t *testing.T) {
	t.Parallel()
	a := newApp(t)
	admin, _ := a.signedIn("admin", "admin")
	folder := t.TempDir()
	lib := a.externalLibrary(admin, "Archive", "shared", folder)
	a.patchLibrary(admin, lib, map[string]any{"writable": true})
	a.patchLibrary(admin, lib, map[string]any{"uploadEnabled": true})

	status, body := a.upload(admin, lib, "Some: Odd/Name.pdf", withMagic("x.pdf", " nothing to read"))
	if status != 200 || body["outcome"] != "added" {
		t.Fatalf("upload: %d %v", status, body)
	}
	if files := libraryFiles(t, folder); !slices.Equal(files, []string{"Name.pdf"}) {
		t.Errorf("the folder holds %v", files)
	}
}

func TestAnUploadIntoAFolderThatCannotBeWrittenLeavesNothing(t *testing.T) {
	t.Parallel()
	a := newApp(t)
	admin, _ := a.signedIn("admin", "admin")
	folder := t.TempDir()
	lib := a.externalLibrary(admin, "Archive", "shared", folder)
	a.patchLibrary(admin, lib, map[string]any{"writable": true})
	a.patchLibrary(admin, lib, map[string]any{"uploadEnabled": true})
	if err := os.Mkdir(filepath.Join(folder, ".uploads"), 0o755); err != nil {
		t.Fatal(err)
	}
	readOnly(t, folder)

	status, body := a.upload(admin, lib, "Emma.epub", emmaBytes(t))
	if status != 409 {
		t.Fatalf("upload: %d %v", status, body)
	}
	if files := libraryFiles(t, folder); len(files) != 0 {
		t.Errorf("the folder holds %v", files)
	}
	if n := len(a.shelfFiles()); n != 0 {
		t.Errorf("%d records", n)
	}
}
