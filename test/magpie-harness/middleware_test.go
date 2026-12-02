package turnguard_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/yetone/magpie/internal/appdir"
	"github.com/yetone/magpie/internal/codexsummary"
	"github.com/yetone/magpie/internal/gwmw"
	"github.com/yetone/magpie/internal/middleware"
	"github.com/yetone/magpie/internal/plugin"
	"github.com/yetone/magpie/internal/settings"
)

func install(t *testing.T, options map[string]any) {
	t.Helper()
	root := os.Getenv("MAGPIE_TURN_GUARD_ROOT")
	if root == "" {
		t.Fatal("Run through scripts/test-magpie.mjs so the plugin and configuration are isolated")
	}
	config := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", config)
	t.Setenv("HOME", t.TempDir())
	t.Setenv("USERPROFILE", os.Getenv("HOME"))
	appdir.UseExecutable("")
	dir := settings.Dir()
	rel, err := filepath.Rel(config, dir)
	if err != nil || strings.HasPrefix(rel, "..") || filepath.IsAbs(rel) {
		t.Fatalf("Refusing to write outside isolated configuration: %q", dir)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(plugin.List{Plugins: []plugin.Entry{{Spec: root, Options: options}}})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "plugins.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	middleware.Reload()
	t.Cleanup(func() {
		for name, state := range middleware.States() {
			if state.Error != "" || state.Last != "" || state.Failures != 0 {
				t.Errorf("Magpie JavaScript engine failed for %s: %+v", name, state)
			}
		}
		middleware.Reload()
	})
}

func request(t *testing.T, body []byte, provider, requestPath string) ([]byte, *middleware.Reject) {
	t.Helper()
	return requestAs(t, body, provider, requestPath, "responses")
}

func requestAs(t *testing.T, body []byte, provider, requestPath, protocol string) ([]byte, *middleware.Reject) {
	t.Helper()
	var req struct {
		Model string `json:"model"`
	}
	if err := json.Unmarshal(body, &req); err != nil {
		t.Fatal(err)
	}
	run := middleware.Begin(middleware.Info{Protocol: protocol, Model: req.Model, Path: requestPath, Agent: "codex", Stream: true})
	if run == nil {
		t.Fatal("Magpie did not load the package as middleware")
	}
	defer run.End()
	result, rejected := run.Request(body)
	if rejected == nil && provider != "" {
		result = run.Tried(result, gwmw.To{ID: provider, Name: provider, Model: "test"})
	}
	return result, rejected
}

func history(n int) []map[string]any {
	items := make([]map[string]any, 0, n*2+1)
	for i := 0; i < n; i++ {
		items = append(items,
			map[string]any{"type": "message", "role": "user", "content": "continue"},
			map[string]any{"type": "message", "role": "assistant", "content": "working"})
	}
	return append(items, map[string]any{"type": "message", "role": "user", "content": "continue"})
}

func bodyFor(model string, items []map[string]any) []byte {
	b, _ := json.Marshal(map[string]any{"model": model, "stream": true, "input": items})
	return b
}

func hasReminder(b []byte) bool { return bytes.Contains(b, []byte("/compact")) }

func warningOptions() map[string]any {
	return map[string]any{"providers": map[string]any{"xingchiapi": map[string]any{"warnAt": 80, "stopAt": 90}}}
}

func nativeBodyFor(protocol, model string, n int) []byte {
	if protocol == "responses" {
		return bodyFor(model, history(n))
	}
	if protocol != "gemini" {
		body, _ := json.Marshal(map[string]any{"model": model, "messages": history(n)})
		return body
	}
	var contents []map[string]any
	for i := 0; i < n; i++ {
		contents = append(contents,
			map[string]any{"role": "user", "parts": []any{map[string]any{"text": "continue"}}},
			map[string]any{"role": "model", "parts": []any{map[string]any{"text": "working"}}})
	}
	contents = append(contents, map[string]any{"role": "user", "parts": []any{map[string]any{"text": "continue"}}})
	body, _ := json.Marshal(map[string]any{"model": model, "contents": contents})
	return body
}

// Reflection keeps the same harness buildable on released hosts that do not
// yet expose the experimental compaction decision.
func hostCompaction() bool {
	f, ok := reflect.TypeOf(gwmw.Reject{}).FieldByName("Compaction")
	return ok && f.Type.Kind() == reflect.Bool
}

func compactionDecision(rej *middleware.Reject) bool {
	if rej == nil || !hostCompaction() {
		return false
	}
	return reflect.ValueOf(*rej).FieldByName("Compaction").Bool()
}

func automaticOptions() map[string]any {
	return map[string]any{"providers": map[string]any{"xingchiapi": map[string]any{"warnAt": 80, "compactAt": 80, "stopAt": 90}}}
}

func TestAutomaticCompactionHostCompatibility(t *testing.T) {
	install(t, automaticOptions())
	in := bodyFor("xingchiapi/test", history(80))
	out, rej := request(t, in, "xingchiapi", "/v1/responses")
	if hostCompaction() {
		if !compactionDecision(rej) || !bytes.Equal(in, out) {
			t.Fatalf("host did not receive a compaction decision with intact history: equal=%v reject=%+v", bytes.Equal(in, out), rej)
		}
	} else if rej != nil || !hasReminder(out) {
		t.Fatalf("older host did not retain its ordinary warning: %s %+v", out, rej)
	}
	_, rej = request(t, bodyFor("xingchiapi/test", history(90)), "xingchiapi", "/v1/responses")
	if rej == nil || rej.Status != 400 || compactionDecision(rej) {
		t.Fatalf("stopAt must pause before requesting another compaction: %+v", rej)
	}
}

func TestExplicitStdioBridgeRequestsCompactionOnExistingHosts(t *testing.T) {
	options := automaticOptions()
	options["compactionBridge"] = "codex-stdio-v1"
	install(t, options)
	in := bodyFor("xingchiapi/test", history(80))
	out, rej := request(t, in, "xingchiapi", "/v1/responses")
	if !bytes.Equal(in, out) || rej == nil {
		t.Fatalf("bridge did not pause with intact history: equal=%v reject=%+v", bytes.Equal(in, out), rej)
	}
	if !compactionDecision(rej) {
		const prefix = "[magpie-turn-guard:compact:v1] "
		if rej.Status != 400 || !strings.HasPrefix(rej.Message, prefix) {
			t.Fatalf("missing exact structured bridge decision: %+v", rej)
		}
		var decision struct {
			Provider  string `json:"provider"`
			Count     int    `json:"count"`
			CompactAt int    `json:"compactAt"`
			Reason    string `json:"reason"`
		}
		if err := json.Unmarshal([]byte(strings.TrimPrefix(rej.Message, prefix)), &decision); err != nil {
			t.Fatal(err)
		}
		if decision.Provider != "xingchiapi" || decision.Count != 80 || decision.CompactAt != 80 || decision.Reason == "" {
			t.Fatalf("bridge decision did not match the request: %+v", decision)
		}
	}
	_, rej = request(t, bodyFor("xingchiapi/test", history(90)), "xingchiapi", "/v1/responses")
	if rej == nil || rej.Status != 400 || strings.HasPrefix(rej.Message, "[magpie-turn-guard:compact:v1]") || compactionDecision(rej) {
		t.Fatalf("bridge mode overrode the hard stop: %+v", rej)
	}
	items := append(history(100), map[string]any{"type": "compaction_trigger"})
	in = bodyFor("xingchiapi/test", items)
	out, rej = request(t, in, "xingchiapi", "/v1/responses")
	if rej != nil || !bytes.Equal(in, out) {
		t.Fatalf("bridge mode blocked compaction: equal=%v reject=%+v", bytes.Equal(in, out), rej)
	}
}

func TestAutomaticCompactionBoundariesAndProviderIsolation(t *testing.T) {
	if !hostCompaction() {
		t.Skip("host has no experimental compaction capability; compatibility covered separately")
	}
	install(t, automaticOptions())
	for _, n := range []int{0, 79, 80, 89} {
		in := bodyFor("xingchiapi/test", history(n))
		out, rej := request(t, in, "xingchiapi", "/v1/responses")
		if n >= 80 {
			if !compactionDecision(rej) || !bytes.Equal(in, out) {
				t.Fatalf("at %d: missing compaction or history changed: equal=%v reject=%+v", n, bytes.Equal(in, out), rej)
			}
		} else if rej != nil || !bytes.Equal(in, out) {
			t.Fatalf("at %d: below-threshold request changed: equal=%v reject=%+v", n, bytes.Equal(in, out), rej)
		}
	}
	for _, model := range []string{"another/test", "group/smart"} {
		in := bodyFor(model, history(85))
		out, rej := request(t, in, "another", "/v1/responses")
		if rej != nil || !bytes.Equal(in, out) {
			t.Fatalf("automatic compaction affected %s: equal=%v reject=%+v", model, bytes.Equal(in, out), rej)
		}
	}
}

func TestAutomaticCompactionPassesSummaryAndResets(t *testing.T) {
	install(t, automaticOptions())
	for _, kind := range []string{"compaction", "compaction_summary", "context_compaction"} {
		items := append(history(100), map[string]any{"type": kind, "encrypted_content": "summary"})
		items = append(items, history(2)...)
		in := bodyFor("xingchiapi/test", items)
		out, rej := request(t, in, "xingchiapi", "/v1/responses")
		if rej != nil || !bytes.Equal(in, out) {
			t.Fatalf("%s did not reset the automatic threshold: equal=%v reject=%+v", kind, bytes.Equal(in, out), rej)
		}
	}
	items := append(history(100), map[string]any{"type": "compaction_trigger"})
	in := bodyFor("xingchiapi/test", items)
	out, rej := request(t, in, "xingchiapi", "/v1/responses")
	if rej != nil || !bytes.Equal(in, out) {
		t.Fatalf("automatic threshold blocked compaction: equal=%v reject=%+v", bytes.Equal(in, out), rej)
	}
}

func TestConfiguredWarnAndStopBoundaries(t *testing.T) {
	install(t, warningOptions())
	for _, n := range []int{0, 79, 80, 89, 90} {
		in := bodyFor("xingchiapi/test", history(n))
		out, rej := request(t, in, "xingchiapi", "/v1/responses")
		if n >= 90 {
			if rej == nil || rej.Status != 400 || !strings.Contains(rej.Message, "/compact") {
				t.Fatalf("at %d: expected actionable non-retryable pause, got %s, %+v", n, out, rej)
			}
			continue
		}
		if rej != nil {
			t.Fatalf("at %d: unexpected reject %+v", n, rej)
		}
		if hasReminder(out) != (n >= 80) {
			t.Fatalf("at %d: reminder=%v", n, hasReminder(out))
		}
	}
}

func TestUnconfiguredProvidersKeepExactRequestBytes(t *testing.T) {
	for _, bridge := range []bool{false, true} {
		t.Run(fmt.Sprintf("bridge=%v", bridge), func(t *testing.T) {
			var options map[string]any
			if bridge {
				options = map[string]any{"compactionBridge": "codex-stdio-v1"}
			}
			install(t, options)
			for _, protocol := range []string{"responses", "chat", "anthropic", "gemini"} {
				for _, provider := range []string{"xingchiapi", "another"} {
					in := append([]byte(" \n"), nativeBodyFor(protocol, provider+"/test", 200)...)
					in = append(in, []byte("  \n")...)
					out, rej := requestAs(t, in, provider, "/v1/test", protocol)
					if rej != nil || !bytes.Equal(in, out) {
						t.Fatalf("unconfigured %s/%s was changed: reject=%+v equal=%v", protocol, provider, rej, bytes.Equal(in, out))
					}
				}
			}
		})
	}
}

func TestUpstreamWarningsAreNeutralAndDeduplicated(t *testing.T) {
	for _, language := range []string{"zh-CN", "en"} {
		t.Run(language, func(t *testing.T) {
			options := warningOptions()
			options["language"] = language
			install(t, options)
			for _, protocol := range []string{"responses", "chat", "anthropic", "gemini"} {
				in := nativeBodyFor(protocol, "xingchiapi/test", 80)
				out, rej := requestAs(t, in, "xingchiapi", "/v1/test", protocol)
				if rej != nil || !hasReminder(out) || bytes.Contains(bytes.ToLower(out), []byte("magpie")) || !bytes.Contains(out, []byte("[turn-guard]")) {
					t.Fatalf("%s upstream warning was not neutral: %s %+v", protocol, out, rej)
				}
				repeated, rej := requestAs(t, out, "xingchiapi", "/v1/test", protocol)
				if rej != nil || !bytes.Equal(out, repeated) {
					t.Fatalf("%s warning was duplicated: %s %+v", protocol, repeated, rej)
				}
				_, rej = requestAs(t, nativeBodyFor(protocol, "xingchiapi/test", 90), "xingchiapi", "/v1/test", protocol)
				if rej == nil || !strings.HasPrefix(rej.Message, "[magpie-turn-guard]") {
					t.Fatalf("%s local pause lost its identifying marker: %+v", protocol, rej)
				}
			}
		})
	}
}

func TestOtherProvidersKeepExactRequestBytes(t *testing.T) {
	install(t, warningOptions())
	in := append([]byte(" \n"), bodyFor("another/test", history(100))...)
	in = append(in, []byte("  \n")...)
	out, rej := request(t, in, "another", "/v1/responses")
	if rej != nil || !bytes.Equal(in, out) {
		t.Fatalf("an unconfigured provider was changed: reject=%+v equal=%v", rej, bytes.Equal(in, out))
	}
}

func TestArbitraryProviderOptions(t *testing.T) {
	install(t, map[string]any{"providers": map[string]any{"another": map[string]any{"warnAt": 2, "stopAt": 3}}, "language": "zh-CN"})
	out, rej := request(t, bodyFor("another/test", history(2)), "another", "/v1/responses")
	if rej != nil || !hasReminder(out) {
		t.Fatalf("custom provider warning failed: %s %+v", out, rej)
	}
	_, rej = request(t, bodyFor("another/test", history(3)), "another", "/v1/responses")
	if rej == nil || rej.Status != 400 {
		t.Fatalf("custom provider stop threshold failed: %+v", rej)
	}
}

func TestRoutedProviderWarnsWithoutRejectingGroup(t *testing.T) {
	install(t, warningOptions())
	in := bodyFor("group/smart", history(95))
	out, rej := request(t, in, "xingchiapi", "/v1/responses")
	if rej != nil || !hasReminder(out) {
		t.Fatalf("group route should warn only: %s %+v", out, rej)
	}
	out, rej = request(t, in, "another", "/v1/responses")
	if rej != nil || !bytes.Equal(in, out) {
		t.Fatalf("another group candidate was changed: %s %+v", out, rej)
	}
}

func TestCompactionRequestsAlwaysPass(t *testing.T) {
	install(t, warningOptions())
	items := append(history(95), map[string]any{"type": "compaction_trigger"})
	in := bodyFor("xingchiapi/test", items)
	out, rej := request(t, in, "xingchiapi", "/v1/responses")
	if rej != nil || !bytes.Equal(in, out) {
		t.Fatalf("native compaction was intercepted: %s %+v", out, rej)
	}
	in = bodyFor("xingchiapi/test", history(95))
	out, rej = request(t, in, "xingchiapi", "/v1/responses/compact")
	if rej != nil || !bytes.Equal(in, out) {
		t.Fatalf("compaction endpoint was intercepted: %s %+v", out, rej)
	}
	for name, instruction := range map[string]string{
		"claude-lead": "Claude Code billing header.\n\nYou are a helpful AI assistant tasked with summarizing conversations.",
		"minis":       "You are a context compaction engine. Your summary will REPLACE the original messages in the conversation context window.",
		"kimi":        "You are a helpful assistant that compacts conversation context.",
		"alma-merge":  "You are UPDATING an existing conversation summary with new activity so the conversation can continue WITHOUT losing context.",
	} {
		t.Run(name, func(t *testing.T) {
			items := history(95)
			payload := map[string]any{"model": "xingchiapi/test", "input": items, "instructions": instruction}
			in, _ := json.Marshal(payload)
			out, rej := request(t, in, "xingchiapi", "/v1/responses")
			if rej != nil || !bytes.Equal(in, out) {
				t.Fatalf("compaction instruction was intercepted: %s %+v", out, rej)
			}
		})
	}
}

func TestCompactedHistoryAndFreshConversationsReset(t *testing.T) {
	install(t, warningOptions())
	for _, kind := range []string{"compaction", "compaction_summary", "context_compaction"} {
		old := history(95)
		old = append(old, map[string]any{"type": kind, "encrypted_content": "opaque-summary"})
		old = append(old, history(2)...)
		in := bodyFor("xingchiapi/test", old)
		out, rej := request(t, in, "xingchiapi", "/v1/responses")
		if rej != nil || hasReminder(out) {
			t.Fatalf("%s boundary kept pre-compaction history: %s %+v", kind, out, rej)
		}
	}
	// A pooled JS runtime cannot leak another chat's near-limit count.
	_, _ = request(t, bodyFor("xingchiapi/test", history(95)), "xingchiapi", "/v1/responses")
	in := bodyFor("xingchiapi/test", history(1))
	out, rej := request(t, in, "xingchiapi", "/v1/responses")
	if rej != nil || !bytes.Equal(in, out) {
		t.Fatalf("another conversation leaked into fresh history: %s %+v", out, rej)
	}
}

func TestReasoningMessagesAndParallelCallsShareOneEstimatedRound(t *testing.T) {
	install(t, map[string]any{"providers": map[string]any{"xingchiapi": map[string]any{"warnAt": 2, "stopAt": 3}}})
	items := []map[string]any{
		{"type": "message", "role": "user", "content": "go"},
		{"type": "reasoning", "id": "r1", "summary": []any{}},
		{"type": "message", "role": "assistant", "content": "checking"},
		{"type": "function_call", "call_id": "c1", "name": "tool", "arguments": "{}"},
		{"type": "function_call", "call_id": "c2", "name": "tool", "arguments": "{}"},
		{"type": "function_call_output", "call_id": "c1", "output": "ok"},
		{"type": "function_call_output", "call_id": "c2", "output": "ok"},
	}
	in := bodyFor("xingchiapi/test", items)
	out, rej := request(t, in, "xingchiapi", "/v1/responses")
	if rej != nil || hasReminder(out) {
		t.Fatalf("one output batch was over-counted: %s %+v", out, rej)
	}
	items = append(items,
		map[string]any{"type": "function_call", "call_id": "c3", "name": "tool", "arguments": "{}"},
		map[string]any{"type": "function_call_output", "call_id": "c3", "output": "ok"})
	out, rej = request(t, bodyFor("xingchiapi/test", items), "xingchiapi", "/v1/responses")
	if rej != nil || !hasReminder(out) {
		t.Fatalf("tool-only output batch was not counted: %s %+v", out, rej)
	}
}

func TestToolSearchHistoryCountsEveryModelReply(t *testing.T) {
	install(t, warningOptions())
	items := make([]map[string]any, 0, 302)
	for i := 0; i < 100; i++ {
		id := fmt.Sprintf("s%d", i)
		items = append(items,
			map[string]any{"type": "message", "role": "user", "content": "search"},
			map[string]any{"type": "tool_search_call", "call_id": id, "execution": "client", "arguments": map[string]any{"query": "tool"}},
			map[string]any{"type": "tool_search_output", "call_id": id, "tools": []any{}},
		)
	}
	in := bodyFor("xingchiapi/test", items)
	_, rej := request(t, in, "xingchiapi", "/v1/responses")
	if rej == nil || rej.Status != 400 || !strings.Contains(rej.Message, "100") {
		t.Fatalf("tool_search history did not reach the stop threshold: %+v", rej)
	}
}

func TestCompactionLeadsWithinMagpieWindowPass(t *testing.T) {
	install(t, warningOptions())
	system := strings.Repeat("billing-header ", 120) + "You are a helpful AI assistant tasked with summarizing conversations."
	items := history(95)
	in, _ := json.Marshal(map[string]any{"model": "xingchiapi/test", "input": items, "instructions": system})
	out, rej := request(t, in, "xingchiapi", "/v1/responses")
	if rej != nil || !bytes.Equal(in, out) {
		t.Fatalf("a compaction system prompt within Magpie's lead was intercepted: %s %+v", out, rej)
	}

	items = history(95)
	items[len(items)-1]["content"] = strings.Repeat("lead ", 200) + "You are performing a CONTEXT CHECKPOINT COMPACTION."
	in = bodyFor("xingchiapi/test", items)
	out, rej = request(t, in, "xingchiapi", "/v1/responses")
	if rej != nil || !bytes.Equal(in, out) {
		t.Fatalf("a compaction ask within Magpie's lead was intercepted: %s %+v", out, rej)
	}
}

func TestWarnZeroDoesNotWarnRoutedGroup(t *testing.T) {
	install(t, map[string]any{"providers": map[string]any{"xingchiapi": map[string]any{"warnAt": 0, "stopAt": 3}}})
	in := bodyFor("group/pool", history(95))
	out, rej := request(t, in, "xingchiapi", "/v1/responses")
	if rej != nil || !bytes.Equal(in, out) {
		t.Fatalf("warnAt=0 still changed a routed request: %s %+v", out, rej)
	}
}

func TestOtherClientProtocolsUseTheirNativeHistoryAndSystemFields(t *testing.T) {
	install(t, map[string]any{"providers": map[string]any{"another": map[string]any{"warnAt": 2, "stopAt": 3}}})
	for _, protocol := range []string{"chat", "anthropic", "gemini"} {
		t.Run(protocol, func(t *testing.T) {
			var payload map[string]any
			if protocol == "gemini" {
				payload = map[string]any{"model": "another/test", "contents": []any{
					map[string]any{"role": "user", "parts": []any{map[string]any{"text": "go"}}},
					map[string]any{"role": "model", "parts": []any{map[string]any{"functionCall": map[string]any{"name": "tool", "args": map[string]any{}}}}},
					map[string]any{"role": "user", "parts": []any{map[string]any{"functionResponse": map[string]any{"name": "tool", "response": map[string]any{"ok": true}}}}},
					map[string]any{"role": "model", "parts": []any{map[string]any{"text": "done"}}},
				}}
			} else {
				payload = map[string]any{"model": "another/test", "messages": history(2)}
			}
			in, _ := json.Marshal(payload)
			out, rej := requestAs(t, in, "another", "/v1/test", protocol)
			if rej != nil || !hasReminder(out) {
				t.Fatalf("%s warning failed: %s %+v", protocol, out, rej)
			}
			var modified map[string]json.RawMessage
			if err := json.Unmarshal(out, &modified); err != nil {
				t.Fatal(err)
			}
			field := map[string]string{"chat": "messages", "anthropic": "system", "gemini": "systemInstruction"}[protocol]
			if !hasReminder(modified[field]) {
				t.Fatalf("%s reminder was not in its native %s field: %s", protocol, field, out)
			}
		})
	}
}

func TestChatCompactionSystemAndDeveloperInstructionsPass(t *testing.T) {
	install(t, warningOptions())
	for _, role := range []string{"system", "developer"} {
		t.Run(role, func(t *testing.T) {
			messages := append([]map[string]any{{"role": role, "content": "You are a context summarization agent. Summarize the conversation."}}, history(95)...)
			in, _ := json.Marshal(map[string]any{"model": "xingchiapi/test", "messages": messages})
			out, rej := requestAs(t, in, "xingchiapi", "/v1/chat/completions", "chat")
			if rej != nil || !bytes.Equal(in, out) {
				t.Fatalf("chat compaction %s instruction was intercepted: %s %+v", role, out, rej)
			}
		})
	}
}

func TestGeminiSystemInstructionCompactionPasses(t *testing.T) {
	install(t, warningOptions())
	var contents []map[string]any
	for i := 0; i < 95; i++ {
		contents = append(contents,
			map[string]any{"role": "user", "parts": []any{map[string]any{"text": "continue"}}},
			map[string]any{"role": "model", "parts": []any{map[string]any{"text": "working"}}})
	}
	contents = append(contents, map[string]any{"role": "user", "parts": []any{map[string]any{"text": "continue"}}})
	in, _ := json.Marshal(map[string]any{
		"model": "xingchiapi/test", "contents": contents,
		"systemInstruction": map[string]any{"parts": []any{map[string]any{"text": "You are a specialized system component responsible for distilling chat history into a structured XML <state_snapshot>."}}},
	})
	out, rej := requestAs(t, in, "xingchiapi", "/v1beta/models/test:streamGenerateContent", "gemini")
	if rej != nil || !bytes.Equal(in, out) {
		t.Fatalf("Gemini compaction systemInstruction was intercepted: %s %+v", out, rej)
	}
}

func TestMagpieDecodedCodexSummaryResetsButDoesNotDisableFutureProtection(t *testing.T) {
	install(t, warningOptions())
	// codexInputAs decodes Magpie's compaction item before middleware sees it.
	// Use Magpie's real prefix rather than inventing a plugin-only marker.
	boundary := append(history(95), codexsummary.UserMessage(codexsummary.Prefix+"\nShort summary."))
	continued := append(append([]map[string]any{}, boundary...), history(3)...)
	out, rej := request(t, bodyFor("xingchiapi/test", continued), "xingchiapi", "/v1/responses")
	if rej != nil || hasReminder(out) {
		t.Fatalf("decoded summary did not reset the estimate to 3: %s %+v", out, rej)
	}
	continued = append(append([]map[string]any{}, boundary...), history(90)...)
	_, rej = request(t, bodyFor("xingchiapi/test", continued), "xingchiapi", "/v1/responses")
	if rej == nil || rej.Status != 400 || !strings.Contains(rej.Message, "/compact") || !strings.Contains(rej.Message, "90") {
		t.Fatalf("decoded summary bypassed protection after 90 new groups: %+v", rej)
	}
}
