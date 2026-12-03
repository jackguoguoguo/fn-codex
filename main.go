package main

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const prefix = "/app/fn-codex-ui"

//go:embed web/* LICENSE NOTICE
var assets embed.FS

type app struct {
	mu        sync.Mutex
	workers   sync.WaitGroup
	ctx       context.Context
	cli       *codex
	epoch     uint64
	status    runtimeStatus
	runtime   string
	home      string
	workspace string
	roots     []string
	localCLI  string
	local     bool
	threadCWD map[string]string
}

func main() {
	socket := flag.String("socket", "", "fnOS gateway Unix socket")
	dev := flag.String("dev", "", "local development port")
	cli := flag.String("cli", "", "existing Codex CLI for local development")
	data := flag.String("data", "", "persistent application data directory")
	flag.Parse()
	if (*dev == "") == (*socket == "") || *data == "" || (*dev == "" && *cli != "") {
		log.Fatal("specify -data and exactly one of -socket or -dev")
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	dir, err := filepath.Abs(*data)
	if err != nil {
		log.Fatal(err)
	}
	a := &app{ctx: ctx, runtime: filepath.Join(dir, "runtime"), home: filepath.Join(dir, "codex"),
		workspace: filepath.Join(dir, "workspace"), localCLI: *cli, local: *dev != "", threadCWD: map[string]string{}}
	for _, path := range []string{a.runtime, a.home, a.workspace} {
		if err := os.MkdirAll(path, 0700); err != nil {
			log.Fatal(err)
		}
	}
	roots := append([]string{a.workspace}, filepath.SplitList(os.Getenv("TRIM_DATA_ACCESSIBLE_PATHS"))...)
	for _, path := range roots {
		if abs, err := filepath.EvalSymlinks(path); err == nil && filepath.IsAbs(abs) {
			a.roots = append(a.roots, abs)
		}
	}
	payload, err := fs.Sub(assets, "web")
	if err != nil {
		log.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET "+prefix, func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, prefix+"/", http.StatusTemporaryRedirect)
	})
	mux.HandleFunc("POST "+prefix+"/api", a.api)
	mux.HandleFunc("GET "+prefix+"/download", a.downloadProjectFile)
	licenseFiles := http.StripPrefix(prefix, http.FileServerFS(assets))
	mux.Handle("GET "+prefix+"/LICENSE", licenseFiles)
	mux.Handle("GET "+prefix+"/NOTICE", licenseFiles)
	mux.Handle("GET "+prefix+"/", http.StripPrefix(prefix, http.FileServerFS(payload)))
	server := &http.Server{ReadHeaderTimeout: 10 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if a.local && r.Host != "127.0.0.1:"+*dev && r.Host != "localhost:"+*dev {
			http.Error(w, "无效的本机访问地址", http.StatusForbidden)
			return
		}
		if !a.local && (r.Header.Get("X-Trim-Isadmin") != "true" || !validUID(r.Header.Get("X-Trim-Userid"))) {
			http.Error(w, "需要飞牛管理员权限", http.StatusForbidden)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'; form-action 'self'")
		mux.ServeHTTP(w, r)
	})}
	if a.local {
		port, err := strconv.ParseUint(*dev, 10, 16)
		if err != nil || port == 0 {
			log.Fatal("invalid development port")
		}
	}
	var listener net.Listener
	if a.local {
		listener, err = net.Listen("tcp", "127.0.0.1:"+*dev)
	} else {
		listener, err = net.Listen("unix", *socket)
		if err == nil {
			err = os.Chmod(*socket, 0660)
		}
	}
	if err != nil {
		log.Fatal(err)
	}
	a.workers.Go(a.boot)
	go func() {
		<-ctx.Done()
		shutdown, close := context.WithTimeout(context.Background(), 5*time.Second)
		defer close()
		_ = server.Shutdown(shutdown)
	}()
	log.Printf("Codex Workbench listening on %s%s/", listener.Addr(), prefix)
	if err := server.Serve(listener); !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
	// Pass through the dispatch lock before waiting so a request already
	// scheduling a runtime change has registered its worker.
	a.mu.Lock()
	a.mu.Unlock()
	a.workers.Wait()
	a.mu.Lock()
	if a.cli != nil {
		<-a.cli.done
	}
	a.mu.Unlock()
}

func validUID(value string) bool {
	_, err := strconv.ParseUint(value, 10, 32)
	return err == nil
}

func (a *app) boot() {
	a.mu.Lock()
	if a.localCLI != "" {
		a.status.Phase = "verifying"
		c, err := startCodex(a.ctx, a.localCLI, a.home, a.workspace)
		a.status.Phase = ""
		if err != nil {
			a.status.Error = err.Error()
		} else {
			a.status.Current = "local"
			a.setCLI(c)
		}
		a.mu.Unlock()
		return
	}
	data, err := os.ReadFile(filepath.Join(a.runtime, "versions.json"))
	switch {
	case errors.Is(err, os.ErrNotExist):
		_ = a.changeRuntime("retry")
	case err != nil:
		a.status.Error = err.Error()
	default:
		var state versions
		if json.Unmarshal(data, &state) != nil || !stableVersion.MatchString(state.Current) ||
			(state.Previous != "" && !stableVersion.MatchString(state.Previous)) {
			a.status.Error = "无法读取已安装的 CLI 版本"
			break
		}
		a.status.versions = state
		if err := a.activateRuntime(state.Current); err != nil {
			if state.Previous == "" {
				a.status.Error = err.Error()
			} else if fallback := a.activateRuntime(state.Previous); fallback != nil {
				a.status.Error = errors.Join(err, fallback).Error()
			} else {
				a.status.Error = "原版本启动失败，已启用上一版本"
			}
		}
	}
	checkNow := a.status.Phase == ""
	a.mu.Unlock()
	if checkNow {
		_, _ = a.checkVersion()
	}
	tick := time.NewTicker(24 * time.Hour)
	defer tick.Stop()
	for {
		select {
		case <-tick.C:
			_, _ = a.checkVersion()
		case <-a.ctx.Done():
			return
		}
	}
}

func (a *app) live() *codex {
	if a.cli != nil {
		select {
		case <-a.cli.done:
			return nil
		default:
			return a.cli
		}
	}
	return nil
}

func (a *app) setCLI(c *codex) {
	a.cli = c
	a.epoch++
	clear(a.threadCWD)
}

func (a *app) workdir(path string) (string, error) {
	if path == "" {
		path = a.workspace
	}
	if !filepath.IsAbs(path) {
		return "", errors.New("请输入项目目录的绝对路径")
	}
	path, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", errors.New("应用无法访问此目录")
	}
	for _, root := range a.roots {
		rel, err := filepath.Rel(root, path)
		if err != nil || !filepath.IsLocal(rel) {
			continue
		}
		if dir, err := os.OpenRoot(path); err == nil {
			dir.Close()
			return path, nil
		}
	}
	return "", errors.New("请选择飞牛应用设置中已授权的目录")
}

func (a *app) browseDirectories(path string) (any, error) {
	dir, err := a.workdir(path)
	if err != nil {
		return nil, err
	}
	entries, err := a.directoryEntries(dir)
	if err != nil {
		return nil, err
	}
	directories := make([]object, 0)
	for _, entry := range entries {
		if entry.IsDir() {
			directories = append(directories, object{"name": entry.Name(), "path": filepath.Join(dir, entry.Name())})
		}
	}
	return object{"path": dir, "parent": a.authorizedParent(dir), "directories": directories}, nil
}

type apiRequest struct {
	Action, ThreadID, CWD, Prompt, Model, Cursor, Decision, LoginID string
	Effort, Mode, Argument, ServiceTier, TurnID                     string
	Seq, Epoch                                                      uint64
	ID                                                              json.RawMessage
	ApprovalsReviewer                                               string
	Path                                                            string
}

func (a *app) api(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("X-Codex-Workbench") != "1" || r.Header.Get("Sec-Fetch-Site") == "cross-site" {
		http.Error(w, "无效的应用请求", http.StatusForbidden)
		return
	}
	var input apiRequest
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10))
	if err := decoder.Decode(&input); err != nil || decoder.Decode(new(any)) != io.EOF {
		http.Error(w, "无效的请求数据", http.StatusBadRequest)
		return
	}
	var result any
	var err error
	switch input.Action {
	case "check":
		result, err = a.checkVersion()
	case "usage":
		a.mu.Lock()
		c := a.live()
		a.mu.Unlock()
		if c == nil {
			err = errors.New("CLI 尚未就绪")
		} else {
			result, err = c.call(r.Context(), "account/rateLimits/read", object{})
		}
	default:
		a.mu.Lock()
		result, err = a.dispatch(r.Context(), input)
		a.mu.Unlock()
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	if err != nil {
		w.WriteHeader(http.StatusConflict)
		_ = json.NewEncoder(w).Encode(object{"error": err.Error()})
		return
	}
	_ = json.NewEncoder(w).Encode(result)
}

func (a *app) dispatch(ctx context.Context, p apiRequest) (any, error) {
	if p.ApprovalsReviewer != "" && p.ApprovalsReviewer != "user" && p.ApprovalsReviewer != "auto_review" {
		return nil, errors.New("无效的审批方式")
	}
	c := a.live()
	switch p.Action {
	case "state":
		status := a.status
		if a.cli != nil && c == nil && status.Phase == "" && status.Error == "" {
			status.Error = "Codex CLI 已退出，请在设置中重试"
		}
		out := object{"runtime": status, "epoch": a.epoch, "ready": c != nil, "workspace": a.workspace, "roots": a.roots}
		if c != nil {
			if p.Epoch != a.epoch {
				p.Seq = 0
			}
			for k, v := range c.events(p.Seq) {
				out[k] = v
			}
		}
		return out, nil
	case "install", "retry", "rollback":
		return nil, a.changeRuntime(p.Action)
	case "workspace":
		return a.workdir(p.CWD)
	case "browseDirectories":
		return a.browseDirectories(p.CWD)
	case "browseFiles":
		return a.browseFiles(p.Path)
	case "diff":
		return a.workingDiff(ctx, p.CWD)
	}
	if c == nil {
		return nil, errors.New("CLI 尚未就绪")
	}
	thread := object{"threadId": p.ThreadID}
	switch p.Action {
	case "account":
		return c.call(ctx, "account/read", object{"refreshToken": false})
	case "login":
		if a.status.Phase == "waiting" {
			return nil, errors.New("CLI 正在切换，请稍后登录")
		}
		return c.startLogin(a.ctx)
	case "cancelLogin":
		return c.call(a.ctx, "account/login/cancel", object{"loginId": p.LoginID})
	case "logout":
		if c.busy() {
			return nil, errors.New("请先结束正在进行的任务或授权")
		}
		return c.call(ctx, "account/logout", object{})
	case "models":
		return c.call(ctx, "model/list", object{"limit": 100})
	case "threads":
		params := object{"limit": 50, "currentAccountOnly": true}
		if p.Cursor != "" {
			params["cursor"] = p.Cursor
		}
		return c.call(ctx, "thread/list", params)
	case "read":
		return a.readThread(ctx, c, p.ThreadID)
	case "archive":
		if c.activeTurn(p.ThreadID) != "" {
			return nil, errors.New("请先停止当前任务")
		}
		return c.call(ctx, "thread/archive", thread)
	case "interrupt":
		id := c.activeTurn(p.ThreadID)
		if id == "" {
			return nil, errors.New("当前没有可停止的任务")
		}
		thread["turnId"] = id
		return c.call(ctx, "turn/interrupt", thread)
	case "decision":
		if p.Decision != "accept" && p.Decision != "decline" {
			return nil, errors.New("无效的审批决定")
		}
		return nil, c.approve(p.ID, p.Decision)
	case "send":
		return a.send(c, p)
	case "approvePlan":
		return a.approvePlan(c, p)
	case "undo":
		return a.undoTurn(ctx, c, p)
	case "rename", "compact", "fork", "delete", "review", "steer", "goal", "mcp", "skills", "plugins", "apps", "hooks", "experimental":
		return a.slashCommand(ctx, c, p)
	default:
		return nil, errors.New("未知操作")
	}
}

func (a *app) approvePlan(c *codex, p apiRequest) (any, error) {
	if p.ThreadID == "" || p.TurnID == "" || c.activeTurn(p.ThreadID) != "" {
		return nil, errors.New("当前没有可批准的方案")
	}
	raw, err := c.call(a.ctx, "thread/read", object{"threadId": p.ThreadID, "includeTurns": true})
	if err != nil {
		return nil, err
	}
	var history struct {
		Thread struct {
			Turns []struct {
				ID, Status string
				Items      []struct{ Type, Text string }
			}
		}
	}
	if err := json.Unmarshal(raw, &history); err != nil {
		return nil, err
	}
	turns := history.Thread.Turns
	if len(turns) > 0 {
		latest := turns[len(turns)-1]
		if latest.ID == p.TurnID && latest.Status == "completed" {
			for _, item := range latest.Items {
				if item.Type == "plan" && strings.TrimSpace(item.Text) != "" {
					p.Prompt = "我批准了上一轮拟定的方案。请按该方案开始执行。"
					p.Mode = "default"
					return a.send(c, p)
				}
			}
		}
	}
	return nil, errors.New("方案已变更或已执行，请刷新会话后确认")
}

func (a *app) send(c *codex, p apiRequest) (any, error) {
	if a.status.Phase == "waiting" {
		return nil, errors.New("CLI 将在任务结束后切换，请稍后发送")
	}
	if strings.TrimSpace(p.Prompt) == "" {
		return nil, errors.New("请输入任务内容")
	}
	if c.activeTurn(p.ThreadID) != "" {
		return nil, errors.New("此会话正在运行任务")
	}
	if p.Mode != "" && (p.Model == "" || (p.Mode != "plan" && p.Mode != "default")) {
		return nil, errors.New("无效的协作模式或模型")
	}
	threadID, cwd, err := a.prepareThread(c, p)
	if err != nil {
		return nil, err
	}
	p.ThreadID = threadID
	params := object{"threadId": p.ThreadID, "cwd": cwd,
		"input": []object{{"type": "text", "text": p.Prompt, "text_elements": []any{}}}}
	if p.Model != "" {
		params["model"] = p.Model
	}
	if p.Effort != "" {
		params["effort"] = p.Effort
	}
	if p.ServiceTier != "" {
		params["serviceTier"] = p.ServiceTier
	}
	if p.ApprovalsReviewer != "" {
		params["approvalsReviewer"] = p.ApprovalsReviewer
	}
	if p.Mode != "" {
		params["collaborationMode"] = object{"mode": p.Mode, "settings": object{
			"model": p.Model, "reasoning_effort": params["effort"], "developer_instructions": nil,
		}}
	}
	turn, err := c.call(a.ctx, "turn/start", params)
	if err != nil {
		return nil, fmt.Errorf("发送失败：%w", err)
	}
	c.observeTurn(p.ThreadID, turn)
	return object{"threadId": p.ThreadID, "turn": turn}, nil
}

func (a *app) prepareThread(c *codex, p apiRequest) (string, string, error) {
	cwd := p.CWD
	if p.ThreadID != "" {
		cwd = a.threadCWD[p.ThreadID]
		if cwd == "" {
			data, err := c.call(a.ctx, "thread/read", object{"threadId": p.ThreadID, "includeTurns": false})
			if err != nil {
				return "", "", err
			}
			var info struct{ Thread struct{ CWD string } }
			if err := json.Unmarshal(data, &info); err != nil || info.Thread.CWD == "" {
				return "", "", errors.New("无法读取会话的项目目录")
			}
			cwd = info.Thread.CWD
		}
	}
	cwd, err := a.workdir(cwd)
	if err != nil {
		return "", "", err
	}
	opts := object{"cwd": cwd, "sandbox": "workspace-write", "approvalPolicy": "on-request"}
	if p.ApprovalsReviewer != "" {
		opts["approvalsReviewer"] = p.ApprovalsReviewer
	}
	if p.Model != "" {
		opts["model"] = p.Model
	}
	if p.ThreadID == "" {
		data, err := c.call(a.ctx, "thread/start", opts)
		if err != nil {
			return "", "", err
		}
		var info struct{ Thread struct{ ID string } }
		if err := json.Unmarshal(data, &info); err != nil || info.Thread.ID == "" {
			return "", "", errors.New("CLI 未返回会话编号")
		}
		p.ThreadID = info.Thread.ID
		a.threadCWD[p.ThreadID] = cwd
	} else if a.threadCWD[p.ThreadID] == "" {
		opts["threadId"] = p.ThreadID
		opts["excludeTurns"] = true
		if _, err := c.call(a.ctx, "thread/resume", opts); err != nil {
			return "", "", err
		}
		a.threadCWD[p.ThreadID] = cwd
	}
	return p.ThreadID, cwd, nil
}
