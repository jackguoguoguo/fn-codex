package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
)

type threadPreferences struct {
	Model             string `json:"model,omitempty"`
	Effort            string `json:"effort,omitempty"`
	ApprovalsReviewer string `json:"approvalsReviewer,omitempty"`
}

func (a *app) readThread(ctx context.Context, c *codex, id string) (any, error) {
	data, err := c.call(ctx, "thread/read", object{"threadId": id, "includeTurns": true})
	if err != nil {
		return nil, err
	}
	var response map[string]json.RawMessage
	if err := json.Unmarshal(data, &response); err != nil {
		return nil, err
	}
	var thread struct {
		Model, ReasoningEffort, ApprovalsReviewer, Path string
		Turns                                           []struct{ ID string }
	}
	if err := json.Unmarshal(response["thread"], &thread); err != nil {
		return nil, err
	}
	retained := make(map[string]bool, len(thread.Turns))
	for _, turn := range thread.Turns {
		retained[turn.ID] = true
	}
	recorded := a.rolloutPreferences(ctx, thread.Path, retained)
	if thread.Model != "" {
		recorded.Model = thread.Model
	}
	if thread.ReasoningEffort != "" {
		recorded.Effort = thread.ReasoningEffort
	}
	if thread.ApprovalsReviewer != "" {
		recorded.ApprovalsReviewer = thread.ApprovalsReviewer
	}
	if recorded.ApprovalsReviewer == "guardian_subagent" {
		recorded.ApprovalsReviewer = "auto_review"
	}
	settings, err := json.Marshal(recorded)
	if err != nil {
		return nil, err
	}
	response["settings"] = settings
	return response, nil
}

func (a *app) rolloutPreferences(ctx context.Context, path string, retained map[string]bool) threadPreferences {
	// A rollout path is supplied by App Server. Keep reads within its session storage.
	relative, err := filepath.Rel(a.home, path)
	if len(retained) == 0 || err != nil || !filepath.IsLocal(relative) || filepath.Ext(relative) != ".jsonl" {
		return threadPreferences{}
	}
	area, _, _ := strings.Cut(filepath.ToSlash(relative), "/")
	if area != "sessions" && area != "archived_sessions" {
		return threadPreferences{}
	}
	root, err := os.OpenRoot(a.home)
	if err != nil {
		return threadPreferences{}
	}
	defer root.Close()
	info, err := root.Stat(relative)
	if err != nil || !info.Mode().IsRegular() {
		return threadPreferences{}
	}
	file, err := root.Open(relative)
	if err != nil {
		return threadPreferences{}
	}
	defer file.Close()
	return recentTurnPreferences(ctx, file, info.Size(), retained)
}

func recentTurnPreferences(ctx context.Context, file *os.File, size int64, retained map[string]bool) threadPreferences {
	const maxRecord = 1 << 20
	buffer := make([]byte, 64<<10)
	var suffix []byte
	skip := false
	for size > 0 && ctx.Err() == nil {
		start := max(0, size-int64(len(buffer)))
		chunk := buffer[:size-start]
		if _, err := file.ReadAt(chunk, start); err != nil {
			break
		}
		for end := len(chunk); end > 0; {
			newline := bytes.LastIndexByte(chunk[:end], '\n')
			part := chunk[newline+1 : end]
			skip = skip || len(part)+len(suffix) > maxRecord
			if !skip {
				line := part
				if len(suffix) > 0 {
					line = append(bytes.Clone(part), suffix...)
				}
				if newline >= 0 || start == 0 {
					if choice, ok := turnPreferences(line, retained); ok {
						return choice
					}
				} else {
					suffix = bytes.Clone(line)
				}
			}
			if newline < 0 {
				break
			}
			suffix = nil
			skip = false
			end = newline
		}
		size = start
	}
	return threadPreferences{}
}

func turnPreferences(line []byte, retained map[string]bool) (threadPreferences, bool) {
	if !bytes.Contains(line, []byte("turn_context")) {
		return threadPreferences{}, false
	}
	var record struct {
		Type    string
		Payload struct {
			TurnID            string `json:"turn_id"`
			Model             string `json:"model"`
			Effort            string `json:"effort"`
			ApprovalsReviewer string `json:"approvals_reviewer"`
		}
	}
	if json.Unmarshal(line, &record) != nil || record.Type != "turn_context" || !retained[record.Payload.TurnID] {
		return threadPreferences{}, false
	}
	p := record.Payload
	return threadPreferences{Model: p.Model, Effort: p.Effort, ApprovalsReviewer: p.ApprovalsReviewer}, true
}
