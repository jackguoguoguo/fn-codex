package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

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
