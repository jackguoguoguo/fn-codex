package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestRolloutPreferencesSelectLatestRetainedTurn(t *testing.T) {
	home := t.TempDir()
	dir := filepath.Join(home, "sessions")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "rollout.jsonl")
	history := `{"type":"turn_context","payload":{"turn_id":"first","model":"model-first","effort":"low","approvals_reviewer":"user"}}` + "\n" +
		`{"type":"turn_context","payload":{"turn_id":"retained","model":"model-retained","effort":"high","approvals_reviewer":"auto_review"}}` + "\n" +
		strings.Repeat("x", (64<<10)-70) + "\n" +
		`{"type":"turn_context","payload":{"turn_id":"removed","model":"model-removed","effort":"low","approvals_reviewer":"user"}}` + "\n" +
		strings.Repeat("x", 2<<20)
	if err := os.WriteFile(path, []byte(history), 0600); err != nil {
		t.Fatal(err)
	}
	a := &app{home: home}
	got := a.rolloutPreferences(t.Context(), path, map[string]bool{"first": true, "retained": true})
	want := threadPreferences{Model: "model-retained", Effort: "high", ApprovalsReviewer: "auto_review"}
	if got != want {
		t.Fatalf("preferences = %+v, want %+v", got, want)
	}
	if got := a.rolloutPreferences(t.Context(), filepath.Join(home, "log.jsonl"), map[string]bool{"retained": true}); got != (threadPreferences{}) {
		t.Fatalf("read preferences outside session storage: %+v", got)
	}
}

func TestProjectFileLink(t *testing.T) {
	parent := t.TempDir()
	root := filepath.Join(parent, "workspace")
	folder := filepath.Join(root, "dist")
	if err := os.MkdirAll(folder, 0700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(folder, "安装 包.fpk")
	outside := filepath.Join(parent, "outside.fpk")
	for _, path := range []string{file, outside} {
		if err := os.WriteFile(path, []byte("package"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	alias := filepath.Join(folder, "alias.fpk")
	if err := os.Symlink(outside, alias); err != nil {
		t.Fatal(err)
	}
	a := &app{roots: []string{root}}
	result, err := a.browseFiles(file)
	if err != nil {
		t.Fatal(err)
	}
	browse := result.(object)
	entries := browse["entries"].([]object)
	if browse["path"] != folder || browse["parent"] != root || len(entries) != 1 || entries[0]["selected"] != true {
		t.Fatalf("unexpected file link result: %#v", browse)
	}
	download := func(path string) *httptest.ResponseRecorder {
		request := httptest.NewRequest(http.MethodGet, "/download?"+url.Values{"path": {path}}.Encode(), nil)
		response := httptest.NewRecorder()
		a.downloadProjectFile(response, request)
		return response
	}
	response := download(file)
	if response.Code != http.StatusOK || response.Body.String() != "package" || response.Header().Get("Content-Disposition") == "" {
		t.Fatalf("expected attachment, got %d %q", response.Code, response.Body.String())
	}
	if download(outside).Code != http.StatusForbidden || download(alias).Code != http.StatusNotFound {
		t.Fatal("served a file outside the authorized root")
	}
}

func TestBrowseDirectoriesStaysWithinAuthorizedRoots(t *testing.T) {
	outer := t.TempDir()
	root := filepath.Join(outer, "project")
	child := filepath.Join(root, "child")
	if err := os.MkdirAll(child, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "file.txt"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	a := &app{workspace: root, roots: []string{root}}
	result, err := a.browseDirectories("")
	if err != nil {
		t.Fatal(err)
	}
	browse := result.(object)
	directories := browse["directories"].([]object)
	if browse["parent"] != "" || len(directories) != 1 || directories[0]["path"] != child {
		t.Fatalf("unexpected authorized root listing: %#v", browse)
	}
	result, err = a.browseDirectories(child)
	if err != nil || result.(object)["parent"] != root {
		t.Fatalf("expected child to link back to the authorized root, got %v (%v)", result, err)
	}
	if _, err := a.browseDirectories(outer); err == nil {
		t.Fatal("browsed outside authorized roots")
	}
}

func TestUnpackCLI(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the downloaded runtime is Linux-only")
	}
	makeArchive := func(name string) *bytes.Buffer {
		t.Helper()
		var data bytes.Buffer
		gz := gzip.NewWriter(&data)
		files := tar.NewWriter(gz)
		for _, path := range []string{vendor + "bin/codex", name} {
			body := []byte("test payload")
			if err := files.WriteHeader(&tar.Header{Name: path, Mode: 0755, Size: int64(len(body))}); err != nil {
				t.Fatal(err)
			}
			if _, err := files.Write(body); err != nil {
				t.Fatal(err)
			}
		}
		if err := files.Close(); err != nil {
			t.Fatal(err)
		}
		if err := gz.Close(); err != nil {
			t.Fatal(err)
		}
		return &data
	}
	dir := t.TempDir()
	if err := unpackCLI(makeArchive(vendor+"codex-path/rg"), dir); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(filepath.Join(dir, "codex-path", "rg"))
	if err != nil || info.Mode().Perm()&0100 == 0 {
		t.Fatalf("missing executable helper: %v", err)
	}
	if err := unpackCLI(makeArchive(vendor+"../../outside"), t.TempDir()); err == nil {
		t.Fatal("accepted a path outside the staged release")
	}
}

func TestCompletedTurnDoesNotBlockRuntimeSwitch(t *testing.T) {
	c := &codex{turns: map[string]string{}, completed: map[string]string{}}
	response := json.RawMessage(`{"turn":{"id":"turn-1","status":"inProgress"}}`)
	c.observeTurn("thread-1", response)
	if !c.busy() {
		t.Fatal("runtime would switch during an active turn")
	}
	c.receive(rpcMessage{Method: "turn/completed", Params: json.RawMessage(`{"threadId":"thread-1","turn":{"id":"turn-1"}}`)})
	c.observeTurn("thread-1", response)
	if c.busy() {
		t.Fatal("late start response prevented switching after the turn completed")
	}
}
