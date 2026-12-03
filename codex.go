package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sync"
	"time"
)

type object = map[string]any

type rpcMessage struct {
	ID     json.RawMessage `json:"id,omitempty"`
	Method string          `json:"method,omitempty"`
	Params json.RawMessage `json:"params,omitempty"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  *struct {
		Message string `json:"message"`
	} `json:"error,omitempty"`
}

type event struct {
	Seq uint64 `json:"seq"`
	rpcMessage
}

type turnOutput struct {
	id       string
	started  time.Time
	measured time.Time
	baseline int64
	tokens   int64
	context  int64
	window   int64
}

type codex struct {
	input        io.WriteCloser
	write        sync.Mutex
	mu           sync.Mutex
	next         uint64
	seq          uint64
	wait         map[string]chan rpcMessage
	asks         map[string]rpcMessage
	turns        map[string]string
	completed    map[string]string
	output       map[string]turnOutput
	log          []event
	done         chan struct{}
	stop         context.CancelFunc
	loginPending bool
	login        json.RawMessage
}

func startCodex(ctx context.Context, binary, home, cwd string) (*codex, error) {
	processCtx, stop := context.WithCancel(ctx)
	cmd := exec.CommandContext(processCtx, binary, "-c", `cli_auth_credentials_store="file"`, "app-server")
	cmd.Env = append(cmd.Environ(), "CODEX_HOME="+home)
	cmd.Dir = cwd
	cmd.Stderr = os.Stderr
	in, err := cmd.StdinPipe()
	if err != nil {
		stop()
		return nil, err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		in.Close()
		stop()
		return nil, err
	}
	cmd.Cancel = in.Close
	cmd.WaitDelay = 3 * time.Second
	if err := cmd.Start(); err != nil {
		in.Close()
		out.Close()
		stop()
		return nil, err
	}
	c := &codex{
		input: in, done: make(chan struct{}), stop: stop, wait: make(map[string]chan rpcMessage),
		asks: make(map[string]rpcMessage), turns: make(map[string]string), completed: make(map[string]string),
		output: make(map[string]turnOutput),
	}
	go func() {
		defer close(c.done)
		defer in.Close()
		s := bufio.NewScanner(out)
		s.Buffer(make([]byte, 64<<10), 64<<20)
		for s.Scan() {
			var msg rpcMessage
			if json.Unmarshal(s.Bytes(), &msg) == nil {
				c.receive(msg)
			}
		}
		if s.Err() != nil {
			_ = cmd.Process.Kill()
		}
		_ = cmd.Wait()
	}()
	_, err = c.call(ctx, "initialize", object{
		"clientInfo":   object{"name": "fn_codex_ui", "title": "Codex Workbench", "version": "0.1.8"},
		"capabilities": object{"experimentalApi": true}, // Required for collaborationMode by some CLI versions.
	})
	if err == nil {
		err = c.send(object{"method": "initialized"})
	}
	if err != nil {
		stop()
		<-c.done
		return nil, err
	}
	return c, nil
}

func (c *codex) busy() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.turns) != 0 || len(c.asks) != 0 || c.loginPending
}

func (c *codex) activeTurn(threadID string) string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.turns[threadID]
}

func (c *codex) observeTurn(threadID string, raw json.RawMessage) {
	var result struct {
		Turn struct{ ID, Status string }
	}
	if json.Unmarshal(raw, &result) == nil && result.Turn.Status == "inProgress" {
		c.mu.Lock()
		defer c.mu.Unlock()
		if c.completed[threadID] != result.Turn.ID {
			c.turns[threadID] = result.Turn.ID
		}
	}
}

func (c *codex) send(msg object) error {
	c.write.Lock()
	defer c.write.Unlock()
	return json.NewEncoder(c.input).Encode(msg)
}

func (c *codex) call(ctx context.Context, method string, params object) (json.RawMessage, error) {
	ctx, cancel := context.WithTimeout(ctx, 40*time.Second)
	defer cancel()
	reply := make(chan rpcMessage, 1)
	c.mu.Lock()
	c.next++
	id := c.next
	key := fmt.Sprint(id)
	c.wait[key] = reply
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		delete(c.wait, key)
		c.mu.Unlock()
	}()
	if err := c.send(object{"id": id, "method": method, "params": params}); err != nil {
		return nil, err
	}
	select {
	case msg := <-reply:
		if msg.Error != nil {
			return nil, errors.New(msg.Error.Message)
		}
		return msg.Result, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-c.done:
		return nil, errors.New("Codex CLI 已退出")
	}
}

func (c *codex) receive(msg rpcMessage) {
	key := string(msg.ID)
	if msg.Method == "" {
		c.mu.Lock()
		if reply := c.wait[key]; reply != nil {
			delete(c.wait, key)
			reply <- msg
		}
		c.mu.Unlock()
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if key != "" {
		switch msg.Method {
		case "item/commandExecution/requestApproval", "item/fileChange/requestApproval":
			c.asks[key] = msg
		default:
			_ = c.send(object{"id": msg.ID, "error": object{"code": -32601, "message": "Unsupported client request"}})
			return
		}
	}
	switch msg.Method {
	case "account/login/completed":
		c.loginPending = false
		c.login = nil
	case "turn/started", "turn/completed", "serverRequest/resolved":
		var p struct {
			ThreadID  string              `json:"threadId"`
			RequestID json.RawMessage     `json:"requestId"`
			Turn      struct{ ID string } `json:"turn"`
		}
		_ = json.Unmarshal(msg.Params, &p)
		switch msg.Method {
		case "turn/started":
			c.turns[p.ThreadID] = p.Turn.ID
			previous := c.output[p.ThreadID]
			c.output[p.ThreadID] = turnOutput{id: p.Turn.ID, started: time.Now(), context: previous.context, window: previous.window}
		case "turn/completed":
			delete(c.turns, p.ThreadID)
			c.completed[p.ThreadID] = p.Turn.ID
			output := c.output[p.ThreadID]
			if output.id == p.Turn.ID && !output.measured.IsZero() {
				output.measured = time.Now()
				c.output[p.ThreadID] = output
			}
		case "serverRequest/resolved":
			delete(c.asks, string(p.RequestID))
		}
	case "thread/tokenUsage/updated":
		c.recordOutput(msg.Params)
		return
	case "thread/reverted":
		var p struct{ ThreadID string }
		if json.Unmarshal(msg.Params, &p) == nil {
			delete(c.output, p.ThreadID)
		}
	case "item/started", "item/completed", "item/agentMessage/delta", "item/plan/delta",
		"turn/diff/updated", "turn/plan/updated", "account/updated", "account/rateLimits/updated",
		"item/commandExecution/requestApproval",
		"item/fileChange/requestApproval":
	default:
		return
	}
	c.seq++
	c.log = append(c.log, event{c.seq, msg})
	if len(c.log) > 1024 {
		clear(c.log[:256])
		c.log = c.log[256:]
	}
}

// recordOutput runs with c.mu held. The first usage update establishes the
// cumulative output count from before this turn.
func (c *codex) recordOutput(params json.RawMessage) {
	var p struct {
		ThreadID, TurnID string
		TokenUsage       struct {
			Total, Last struct {
				OutputTokens *int64
				TotalTokens  int64
			}
			ModelContextWindow int64
		}
	}
	if json.Unmarshal(params, &p) != nil || p.TokenUsage.Total.OutputTokens == nil || p.TokenUsage.Last.OutputTokens == nil {
		return
	}
	output := c.output[p.ThreadID]
	if output.started.IsZero() || output.id != p.TurnID || c.turns[p.ThreadID] != p.TurnID {
		return
	}
	total, last := *p.TokenUsage.Total.OutputTokens, *p.TokenUsage.Last.OutputTokens
	if total < last || last < 0 {
		return
	}
	output.context = p.TokenUsage.Last.TotalTokens
	output.window = p.TokenUsage.ModelContextWindow
	if output.measured.IsZero() {
		output.baseline = total - last
	}
	tokens := total - output.baseline
	if tokens <= output.tokens {
		c.output[p.ThreadID] = output
		return
	}
	output.tokens = tokens
	output.measured = time.Now()
	c.output[p.ThreadID] = output
}

func (c *codex) events(after uint64) object {
	c.mu.Lock()
	defer c.mu.Unlock()
	events := make([]event, 0)
	for _, e := range c.log {
		if e.Seq > after {
			events = append(events, e)
		}
	}
	asks := make([]rpcMessage, 0, len(c.asks))
	for _, msg := range c.asks {
		asks = append(asks, msg)
	}
	turns := make(map[string]string, len(c.turns))
	for thread, turn := range c.turns {
		turns[thread] = turn
	}
	outputRates := make(map[string]float64)
	contextUsage := make(map[string]object)
	now := time.Now()
	for thread, output := range c.output {
		if output.window > 0 {
			contextUsage[thread] = object{"tokens": output.context, "window": output.window}
		}
		if output.measured.IsZero() {
			continue
		}
		end := output.measured
		if turns[thread] == output.id {
			end = now
		}
		if seconds := end.Sub(output.started).Seconds(); seconds > 0 {
			outputRates[thread] = float64(output.tokens) / seconds
		}
	}
	return object{"seq": c.seq, "events": events, "requests": asks, "turns": turns,
		"outputRates":  outputRates,
		"contextUsage": contextUsage,
		"login":        c.login,
		"reset":        after > c.seq || len(c.log) > 0 && c.log[0].Seq > after+1}
}

func (c *codex) startLogin(ctx context.Context) (json.RawMessage, error) {
	c.mu.Lock()
	if c.loginPending {
		data := c.login
		c.mu.Unlock()
		return data, nil
	}
	c.loginPending = true
	c.mu.Unlock()
	data, err := c.call(ctx, "account/login/start", object{"type": "chatgptDeviceCode"})
	c.mu.Lock()
	if err != nil {
		c.loginPending = false
	} else if c.loginPending {
		c.login = data
	}
	c.mu.Unlock()
	return data, err
}

func (c *codex) approve(id json.RawMessage, decision string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	key := string(id)
	if _, ok := c.asks[key]; !ok {
		return errors.New("此请求已处理")
	}
	if err := c.send(object{"id": id, "result": object{"decision": decision}}); err != nil {
		return err
	}
	delete(c.asks, key)
	return nil
}
