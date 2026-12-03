package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strings"
	"time"
)

func (a *app) undoTurn(ctx context.Context, c *codex, p apiRequest) (any, error) {
	if p.ThreadID == "" || p.TurnID == "" {
		return nil, errors.New("当前没有可撤回的轮次")
	}
	if a.status.Phase == "waiting" || c.activeTurn(p.ThreadID) != "" {
		return nil, errors.New("请等待当前任务或 CLI 切换结束")
	}
	data, err := c.call(ctx, "thread/turns/list", object{
		"threadId": p.ThreadID, "limit": 1, "sortDirection": "desc", "itemsView": "full",
	})
	if err != nil {
		return nil, fmt.Errorf("无法读取待撤回的轮次：%w", err)
	}
	var history struct {
		Data []struct {
			ID, Status string
			Items      []struct {
				Type    string
				Content []struct{ Type, Text string }
			}
		}
	}
	if err := json.Unmarshal(data, &history); err != nil {
		return nil, err
	}
	if len(history.Data) == 0 || history.Data[0].ID != p.TurnID || history.Data[0].Status == "inProgress" {
		return nil, errors.New("最近一轮已变更，请刷新会话后确认")
	}
	var prompt string
	for _, item := range history.Data[0].Items {
		if item.Type != "userMessage" {
			continue
		}
		var parts []string
		for _, input := range item.Content {
			if input.Type == "text" {
				parts = append(parts, input.Text)
			}
		}
		prompt = strings.Join(parts, "\n")
		break
	}
	if strings.TrimSpace(prompt) == "" {
		return nil, errors.New("最近一轮没有可恢复的文字提示")
	}
	if _, _, err := a.prepareThread(c, p); err != nil {
		return nil, err
	}
	if c.activeTurn(p.ThreadID) != "" {
		return nil, errors.New("会话正在运行任务，请稍后重试")
	}
	if _, err := c.call(a.ctx, "thread/revert", object{
		"threadId": p.ThreadID, "beforeTurnId": p.TurnID,
	}); err != nil {
		return nil, fmt.Errorf("撤回失败：%w", err)
	}
	return object{"prompt": prompt}, nil
}

func (a *app) workingDiff(ctx context.Context, path string) (any, error) {
	cwd, err := a.workdir(path)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	git := func(directory string, args ...string) *exec.Cmd {
		cmd := exec.CommandContext(ctx, "git", append([]string{"--no-pager", "-c", "core.fsmonitor=false"}, args...)...)
		cmd.Dir = directory
		return cmd
	}
	root, err := git(cwd, "rev-parse", "--show-toplevel").Output()
	if err != nil {
		return nil, errors.New("无法读取当前 Git 仓库")
	}
	cwd, err = a.workdir(strings.TrimSuffix(string(root), "\n"))
	if err != nil {
		return nil, err
	}
	base := []string{"diff", "--no-ext-diff", "--no-textconv", "--no-color"}
	diffs := [][]string{append(base, "HEAD", "--")}
	if git(cwd, "rev-parse", "--verify", "HEAD").Run() != nil {
		diffs = [][]string{append(base, "--cached", "--"), append(base, "--")}
	}
	const limit = 256 << 10
	var text strings.Builder
	commands := append(diffs, []string{"ls-files", "--others", "--exclude-standard"})
	for index, args := range commands {
		cmd := git(cwd, args...)
		stream, err := cmd.StdoutPipe()
		if err != nil {
			return nil, err
		}
		if err := cmd.Start(); err != nil {
			return nil, err
		}
		remaining := limit - text.Len()
		data, readErr := io.ReadAll(io.LimitReader(stream, int64(remaining+1)))
		stream.Close()
		waitErr := cmd.Wait()
		if readErr != nil {
			return nil, readErr
		}
		if index == len(commands)-1 && len(data) > 0 {
			text.WriteString("\n未跟踪文件\n")
		}
		if len(data) > remaining {
			text.Write(data[:remaining])
			text.WriteString("\n… 输出已截断")
			break
		}
		if waitErr != nil {
			return nil, fmt.Errorf("读取 Git 改动失败：%w", waitErr)
		}
		text.Write(data)
	}
	if text.Len() == 0 {
		text.WriteString("工作区没有改动")
	}
	return object{"text": text.String()}, nil
}

func (a *app) slashCommand(ctx context.Context, c *codex, p apiRequest) (any, error) {
	thread := object{"threadId": p.ThreadID}
	argument := strings.TrimSpace(p.Argument)
	switch p.Action {
	case "experimental":
		return c.call(ctx, "experimentalFeature/list", object{"limit": 100})
	case "mcp":
		options := object{"limit": 100}
		if p.ThreadID != "" && a.threadCWD[p.ThreadID] != "" {
			options["threadId"] = p.ThreadID
		}
		return c.call(ctx, "mcpServerStatus/list", options)
	case "skills", "plugins", "apps", "hooks":
		cwd, err := a.workdir(p.CWD)
		if err != nil {
			return nil, err
		}
		switch p.Action {
		case "skills":
			return c.call(ctx, "skills/list", object{"cwds": []string{cwd}})
		case "plugins":
			return c.call(ctx, "plugin/list", object{"cwds": []string{cwd}})
		case "apps":
			return c.call(ctx, "app/list", object{"limit": 100})
		case "hooks":
			return c.call(ctx, "hooks/list", object{"cwds": []string{cwd}})
		}
	}
	if p.ThreadID == "" && p.Action != "review" {
		return nil, errors.New("请先打开一个会话")
	}
	switch p.Action {
	case "rename":
		if argument == "" {
			return nil, errors.New("请输入会话名称")
		}
		thread["name"] = argument
		return c.call(ctx, "thread/name/set", thread)
	case "steer":
		id := c.activeTurn(p.ThreadID)
		if id == "" || argument == "" {
			return nil, errors.New("发送引导前需要有正在运行的任务和引导内容")
		}
		if p.TurnID == "" || id != p.TurnID {
			return nil, errors.New("任务已切换，请确认后重新发送引导")
		}
		thread["expectedTurnId"] = id
		thread["input"] = []object{{"type": "text", "text": p.Argument, "text_elements": []any{}}}
		return c.call(ctx, "turn/steer", thread)
	case "goal":
		if argument == "" {
			return c.call(ctx, "thread/goal/get", thread)
		}
		thread["origin"] = "user"
		if argument == "clear" {
			return c.call(ctx, "thread/goal/clear", thread)
		}
		if argument == "pause" || argument == "resume" {
			thread["status"] = "active"
			if argument == "pause" {
				thread["status"] = "paused"
			}
		} else {
			thread["objective"] = argument
		}
		return c.call(ctx, "thread/goal/set", thread)
	}
	if a.status.Phase == "waiting" || c.activeTurn(p.ThreadID) != "" {
		return nil, errors.New("请等待当前任务或 CLI 切换结束")
	}
	switch p.Action {
	case "delete":
		result, err := c.call(ctx, "thread/delete", thread)
		if err == nil {
			delete(a.threadCWD, p.ThreadID)
		}
		return result, err
	case "compact", "fork", "review":
		threadID, cwd, err := a.prepareThread(c, p)
		if err != nil {
			return nil, err
		}
		thread["threadId"] = threadID
		switch p.Action {
		case "compact":
			return c.call(ctx, "thread/compact/start", thread)
		case "fork":
			thread["cwd"] = cwd
			thread["sandbox"] = "workspace-write"
			thread["approvalPolicy"] = "on-request"
			thread["excludeTurns"] = true
			return c.call(ctx, "thread/fork", thread)
		case "review":
			target := object{"type": "uncommittedChanges"}
			if argument == "--base" {
				return nil, errors.New("请输入基准分支")
			}
			if branch, ok := strings.CutPrefix(argument, "--base "); ok {
				if strings.TrimSpace(branch) == "" {
					return nil, errors.New("请输入基准分支")
				}
				target = object{"type": "baseBranch", "branch": strings.TrimSpace(branch)}
			} else if argument != "" {
				target = object{"type": "custom", "instructions": argument}
			}
			thread["target"] = target
			turn, err := c.call(ctx, "review/start", thread)
			if err != nil {
				return nil, err
			}
			c.observeTurn(threadID, turn)
			return object{"threadId": threadID, "turn": turn}, nil
		}
	}
	return nil, errors.New("未知的斜杠命令")
}
