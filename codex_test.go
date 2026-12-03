package main

import (
	"encoding/json"
	"testing"
	"time"
)

func TestTurnOutputRate(t *testing.T) {
	c := &codex{
		turns: map[string]string{}, completed: map[string]string{}, output: map[string]turnOutput{},
	}
	notify := func(method, params string) {
		c.receive(rpcMessage{Method: method, Params: json.RawMessage(params)})
	}
	rates := func() map[string]float64 {
		return c.events(0)["outputRates"].(map[string]float64)
	}
	notify("turn/started", `{"threadId":"thread","turn":{"id":"first"}}`)
	if len(rates()) != 0 {
		t.Fatal("rate shown before any usage was reported")
	}
	notify("thread/tokenUsage/updated", `{"threadId":"thread","turnId":"first","tokenUsage":{"total":{"outputTokens":140},"last":{"outputTokens":40}}}`)
	update := `{"threadId":"thread","turnId":"first","tokenUsage":{"total":{"outputTokens":175},"last":{"outputTokens":35,"totalTokens":840},"modelContextWindow":1000}}`
	notify("thread/tokenUsage/updated", update)
	notify("thread/tokenUsage/updated", update)
	output := c.output["thread"]
	if output.tokens != 75 || rates()["thread"] <= 0 {
		t.Fatalf("expected an average based on 75 output tokens, got %+v", output)
	}
	output.started = time.Now().Add(-time.Second)
	c.output["thread"] = output
	notify("turn/completed", `{"threadId":"thread","turn":{"id":"first"}}`)
	output = c.output["thread"]
	want := 75 / output.measured.Sub(output.started).Seconds()
	if rate := rates()["thread"]; rate != want {
		t.Fatalf("final output rate = %v, want %v", rate, want)
	}
	notify("turn/started", `{"threadId":"thread","turn":{"id":"second"}}`)
	notify("thread/tokenUsage/updated", update)
	if len(rates()) != 0 {
		t.Fatal("previous turn's output contributed to the new turn")
	}
	usage := c.events(0)["contextUsage"].(map[string]object)["thread"]
	if usage["tokens"] != int64(840) || usage["window"] != int64(1000) {
		t.Fatalf("context usage was lost while the new turn was starting: %#v", usage)
	}
}

func TestSteeringRejectsReplacedTurn(t *testing.T) {
	a := &app{}
	c := &codex{turns: map[string]string{"thread": "new"}}
	_, err := a.slashCommand(t.Context(), c, apiRequest{
		Action: "steer", ThreadID: "thread", TurnID: "old", Argument: "correct the approach",
	})
	if err == nil {
		t.Fatal("steering for a replaced turn was accepted")
	}
}
