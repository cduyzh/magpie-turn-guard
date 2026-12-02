package codexharness_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	// The real application imports agent, which registers User-Agent identities.
	_ "github.com/yetone/magpie/internal/agent"
	"github.com/yetone/magpie/internal/appdir"
	"github.com/yetone/magpie/internal/gateway"
	"github.com/yetone/magpie/internal/gwmw"
	"github.com/yetone/magpie/internal/middleware"
	"github.com/yetone/magpie/internal/plugin"
	"github.com/yetone/magpie/internal/provider"
	"github.com/yetone/magpie/internal/settings"
	"github.com/yetone/magpie/internal/testenv"
)

func TestMain(m *testing.M) {
	testenv.Offline()
	os.Exit(testenv.Run(m))
}

type wireRequest struct {
	Model          string           `json:"model"`
	Stream         bool             `json:"stream"`
	Input          []map[string]any `json:"input"`
	ClientMetadata map[string]any   `json:"client_metadata"`
}
type observed struct {
	summary  bool
	input    []map[string]any
	metadata map[string]any
}
type upstream struct {
	scenario          string
	mu                sync.Mutex
	normal, summaries int
	requests          []observed
}

func itemText(item map[string]any) string {
	if s, ok := item["content"].(string); ok {
		return s
	}
	parts, _ := item["content"].([]any)
	var out strings.Builder
	for _, part := range parts {
		if p, ok := part.(map[string]any); ok {
			if s, ok := p["text"].(string); ok {
				out.WriteString(s)
			}
		}
	}
	return out.String()
}
func asksSummary(body wireRequest) bool {
	if raw, ok := body.ClientMetadata["x-codex-turn-metadata"].(string); ok {
		var meta map[string]any
		if json.Unmarshal([]byte(raw), &meta) == nil && meta["request_kind"] == "compaction" {
			return true
		}
	}
	for i := len(body.Input) - 1; i >= 0; i-- {
		if body.Input[i]["type"] == "compaction_trigger" {
			return true
		}
		if body.Input[i]["role"] == "user" {
			return strings.HasPrefix(itemText(body.Input[i]), "You are performing a CONTEXT CHECKPOINT COMPACTION.")
		}
	}
	return false
}
func (up *upstream) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var body wireRequest
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		http.Error(w, err.Error(), 400)
		return
	}
	summary := asksSummary(body)
	up.mu.Lock()
	up.requests = append(up.requests, observed{summary: summary, input: body.Input, metadata: body.ClientMetadata})
	if summary {
		up.summaries++
	} else {
		up.normal++
	}
	normal, index := up.normal, len(up.requests)
	up.mu.Unlock()
	if summary && up.scenario == "summary-failure" {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(400)
		fmt.Fprint(w, `{"error":{"message":"e2e deliberate summary refusal","type":"invalid_request_error"}}`)
		return
	}
	if summary && up.scenario == "interrupt" {
		<-r.Context().Done()
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	event := func(typ string, value map[string]any) {
		value["type"] = typ
		b, _ := json.Marshal(value)
		fmt.Fprintf(w, "event: %s\ndata: %s\n\n", typ, b)
		w.(http.Flusher).Flush()
	}
	id := fmt.Sprintf("resp_e2e_%d", index)
	event("response.created", map[string]any{"response": map[string]any{"id": id, "status": "in_progress", "output": []any{}}})
	var item map[string]any
	if summary {
		item = map[string]any{"type": "message", "id": fmt.Sprintf("msg_%d", index), "role": "assistant", "status": "completed", "content": []any{map[string]any{"type": "output_text", "text": "E2E_SUMMARY: the printf tool completed; continue the user's pending task.", "annotations": []any{}}}}
	} else if normal == 1 {
		item = map[string]any{"type": "function_call", "id": "fc_e2e", "call_id": "call_e2e", "name": "exec_command", "arguments": `{"cmd":"printf E2E_TOOL_DONE","max_output_tokens":20}`}
	} else {
		item = map[string]any{"type": "message", "id": fmt.Sprintf("msg_%d", index), "role": "assistant", "status": "completed", "content": []any{map[string]any{"type": "output_text", "text": fmt.Sprintf("E2E_FINAL_%d", normal), "annotations": []any{}}}}
	}
	// Magpie's protocol adapters consume incremental tool/text events; sending
	// only a terminal item is not a complete Responses stream through that path.
	added := map[string]any{}
	for key, value := range item {
		added[key] = value
	}
	added["status"] = "in_progress"
	if item["type"] == "function_call" {
		added["arguments"] = ""
	} else {
		added["content"] = []any{}
	}
	event("response.output_item.added", map[string]any{"output_index": 0, "item": added})
	if item["type"] == "function_call" {
		event("response.function_call_arguments.delta", map[string]any{"output_index": 0, "item_id": item["id"], "delta": item["arguments"]})
		event("response.function_call_arguments.done", map[string]any{"output_index": 0, "item_id": item["id"], "arguments": item["arguments"]})
	} else {
		part := item["content"].([]any)[0].(map[string]any)
		event("response.content_part.added", map[string]any{"output_index": 0, "content_index": 0, "item_id": item["id"], "part": map[string]any{"type": "output_text", "text": "", "annotations": []any{}}})
		event("response.output_text.delta", map[string]any{"output_index": 0, "content_index": 0, "item_id": item["id"], "delta": part["text"]})
		event("response.output_text.done", map[string]any{"output_index": 0, "content_index": 0, "item_id": item["id"], "text": part["text"]})
		event("response.content_part.done", map[string]any{"output_index": 0, "content_index": 0, "item_id": item["id"], "part": part})
	}
	event("response.output_item.done", map[string]any{"output_index": 0, "item": item})
	event("response.completed", map[string]any{"response": map[string]any{"id": id, "status": "completed", "output": []any{item}, "usage": map[string]any{"input_tokens": 10, "output_tokens": 5, "total_tokens": 15}}})
}

func assistantGroups(items []map[string]any) int {
	n := 0
	for _, it := range items {
		if it["role"] == "assistant" || it["type"] == "function_call" {
			n++
		}
	}
	return n
}
func checkPairs(t *testing.T, items []map[string]any) {
	t.Helper()
	calls, results := map[string]bool{}, map[string]bool{}
	for _, it := range items {
		id, _ := it["call_id"].(string)
		if it["type"] == "function_call" {
			calls[id] = true
		}
		if it["type"] == "function_call_output" {
			results[id] = true
		}
	}
	for id := range calls {
		if !results[id] {
			t.Errorf("tool call %s has no result", id)
		}
	}
	for id := range results {
		if !calls[id] {
			t.Errorf("tool result %s has no call", id)
		}
	}
}

func TestCodexAutomaticCompaction(t *testing.T) {
	root, node, codex := os.Getenv("MAGPIE_TURN_GUARD_ROOT"), os.Getenv("MAGPIE_TURN_GUARD_NODE"), os.Getenv("MAGPIE_TURN_GUARD_CODEX")
	if root == "" || node == "" || codex == "" {
		t.Fatal("Run through scripts/test-codex.mjs with MAGPIE_SOURCE and MAGPIE_TURN_GUARD_CODEX")
	}
	for _, scenario := range []string{"success", "other-provider", "summary-failure", "interrupt"} {
		t.Run(scenario, func(t *testing.T) {
			home := t.TempDir()
			config := filepath.Join(home, ".config")
			for name, value := range map[string]string{"HOME": home, "USERPROFILE": home, "XDG_CONFIG_HOME": config, "XDG_CACHE_HOME": filepath.Join(home, ".cache")} {
				t.Setenv(name, value)
			}
			appdir.UseExecutable("")
			dir := settings.Dir()
			rel, err := filepath.Rel(config, dir)
			if err != nil || strings.HasPrefix(rel, "..") || filepath.IsAbs(rel) {
				t.Fatalf("configuration escaped sandbox: %q", dir)
			}
			if err := os.MkdirAll(dir, 0700); err != nil {
				t.Fatal(err)
			}
			options := map[string]any{"compactionBridge": "codex-stdio-v1", "providers": map[string]any{"xingchiapi": map[string]any{"warnAt": 3, "compactAt": 3, "stopAt": 8}}}
			data, _ := json.Marshal(plugin.List{Plugins: []plugin.Entry{{Spec: root, Options: options}}})
			if err := os.WriteFile(filepath.Join(dir, "plugins.json"), data, 0600); err != nil {
				t.Fatal(err)
			}
			middleware.Reload()
			defer middleware.Reload()
			remove := gwmw.Use(middleware.Chain{})
			defer remove()
			t.Cleanup(plugin.Settle)
			up := &upstream{scenario: scenario}
			var driverOutput []byte
			defer func() {
				evidence := os.Getenv("MAGPIE_TURN_GUARD_EVIDENCE")
				if evidence == "" {
					return
				}
				up.mu.Lock()
				defer up.mu.Unlock()
				requests := make([]map[string]any, 0, len(up.requests))
				for _, request := range up.requests {
					requests = append(requests, map[string]any{"summary": request.summary, "input": request.input, "clientMetadata": request.metadata})
				}
				var driver any
				if json.Unmarshal(bytes.TrimSpace(driverOutput), &driver) != nil {
					driver = string(driverOutput)
				}
				report := map[string]any{"scenario": scenario, "passed": !t.Failed(), "normalRequests": up.normal, "summaryRequests": up.summaries, "pluginOptions": options,
					"driver": driver, "requests": requests, "middlewareStates": middleware.States()}
				data, err := json.MarshalIndent(report, "", "  ")
				if err == nil {
					err = os.WriteFile(filepath.Join(evidence, scenario+".json"), append(data, '\n'), 0600)
				}
				if err != nil {
					t.Errorf("cannot write isolated test evidence: %v", err)
				}
			}()
			vendor := httptest.NewServer(up)
			defer vendor.Close()
			for _, id := range []string{"xingchiapi", "another"} {
				if err := provider.Save(provider.Provider{ID: id, Name: id, Key: "e2e-local-only", Models: []string{"e2e-test"}, Responses: vendor.URL + "/v1"}); err != nil {
					t.Fatal(err)
				}
			}
			handler := gateway.New().Handler()
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodGet && r.URL.Path == "/__turn_guard_e2e/status" {
					up.mu.Lock()
					defer up.mu.Unlock()
					json.NewEncoder(w).Encode(map[string]any{"normal": up.normal, "summaries": up.summaries})
					return
				}
				raw, _ := io.ReadAll(r.Body)
				r.Body = io.NopCloser(bytes.NewReader(raw))
				var in wireRequest
				json.Unmarshal(raw, &in)
				t.Logf("gateway request path=%s model=%s stream=%v user-agent=%s items=%d groups=%d summary=%v", r.URL.Path, in.Model, in.Stream, r.Header.Get("User-Agent"), len(in.Input), assistantGroups(in.Input), asksSummary(in))
				handler.ServeHTTP(w, r)
			}))
			defer server.Close()
			command := exec.Command(node, filepath.Join(root, "test/codex-harness/driver.mjs"))
			command.Env = append(os.Environ(), "MAGPIE_TURN_GUARD_GATEWAY="+server.URL+"/v1", "MAGPIE_TURN_GUARD_SCENARIO="+scenario, "MAGPIE_TURN_GUARD_STATUS="+server.URL+"/__turn_guard_e2e/status")
			output, err := command.CombinedOutput()
			driverOutput = output
			up.mu.Lock()
			defer up.mu.Unlock()
			t.Logf("observed upstream normal=%d summaries=%d", up.normal, up.summaries)
			t.Logf("middleware states: %+v", middleware.States())
			if err != nil {
				t.Fatalf("real Codex bridge failed: %v\n%s", err, output)
			}
			t.Logf("driver: %s", bytes.TrimSpace(output))
			if scenario == "other-provider" {
				if up.summaries != 0 {
					t.Fatalf("unconfigured provider compacted %d times", up.summaries)
				}
			} else if scenario == "summary-failure" || scenario == "interrupt" {
				if up.summaries == 0 || up.normal != 3 {
					t.Fatalf("failed/interrupted compaction must not continue: normal=%d summaries=%d", up.normal, up.summaries)
				}
			} else {
				if up.summaries < 2 {
					t.Fatalf("expected repeat compaction across distinct windows, got %d", up.summaries)
				}
				for i, request := range up.requests {
					if !request.summary {
						continue
					}
					if i+1 == len(up.requests) {
						t.Fatal("compaction did not continue")
					}
					next := up.requests[i+1]
					if next.summary || assistantGroups(next.input) != 0 || len(next.input) >= len(request.input) {
						t.Fatalf("history not replaced after summary: before=%d groups=%d after=%d groups=%d", len(request.input), assistantGroups(request.input), len(next.input), assistantGroups(next.input))
					}
					pending := ""
					for j := len(request.input) - 1; j >= 0; j-- {
						if text := itemText(request.input[j]); request.input[j]["role"] == "user" && strings.HasPrefix(text, "E2E_USER_") {
							pending = text
							break
						}
					}
					occurrences := 0
					for _, item := range next.input {
						occurrences += strings.Count(itemText(item), pending)
					}
					if pending == "" || occurrences != 1 {
						t.Fatalf("pending user must survive native compaction exactly once: pending=%q occurrences=%d", pending, occurrences)
					}
				}
			}
			counts := make([]int, 0, len(up.requests))
			commandOutputSeen := false
			for _, request := range up.requests {
				counts = append(counts, len(request.input))
				checkPairs(t, request.input)
				for _, item := range request.input {
					if item["type"] == "function_call_output" && strings.Contains(fmt.Sprint(item["output"]), "E2E_TOOL_DONE") {
						commandOutputSeen = true
					}
				}
			}
			if !commandOutputSeen {
				t.Fatal("real Codex did not return the actual printf command output")
			}
			t.Logf("upstream normal=%d summaries=%d input-items=%v; all tool calls/results balanced", up.normal, up.summaries, counts)
			for name, state := range middleware.States() {
				if state.Error != "" || state.Failures != 0 {
					t.Errorf("middleware failed %s: %+v", name, state)
				}
			}
		})
	}
}
