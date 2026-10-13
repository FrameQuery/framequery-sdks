package framequery

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
)

var conformanceDir = filepath.Join("..", "conformance")

func TestMain(m *testing.M) {
	for _, name := range []string{envAPIKey, envBaseURL, envWebhookSecret, envLog} {
		os.Unsetenv(name)
	}
	os.Exit(m.Run())
}

type jsonMap = map[string]any

func loadFixture(t testing.TB, name string) jsonMap {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(conformanceDir, name))
	if err != nil {
		t.Fatalf("read fixture %s: %v", name, err)
	}
	var out jsonMap
	if err := json.Unmarshal(data, &out); err != nil {
		t.Fatalf("decode fixture %s: %v", name, err)
	}
	return out
}

func cases(t testing.TB, fixture jsonMap, key string) []jsonMap {
	t.Helper()
	raw, ok := fixture[key].([]any)
	if !ok || len(raw) == 0 {
		t.Fatalf("fixture has no %q cases", key)
	}
	out := make([]jsonMap, len(raw))
	for i, c := range raw {
		out[i] = c.(jsonMap)
	}
	return out
}

func mustJSON(t testing.TB, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// ---------------------------------------------------------------------------------------------
// A scripted transport

type timeoutError struct{}

func (timeoutError) Error() string   { return "i/o timeout" }
func (timeoutError) Timeout() bool   { return true }
func (timeoutError) Temporary() bool { return false }

type recordedRequest struct {
	method string
	url    string
	header http.Header
	length int64
	body   []byte
}

func (r recordedRequest) get(name string) (string, bool) { return headerValue(r.header, name) }

// script serves canned responses in order ({status, headers, body} or {"network_error": true} /
// {"timeout": true}) and records every request.
type script struct {
	t         testing.TB
	mu        sync.Mutex
	responses []jsonMap
	requests  []recordedRequest
}

func newScript(t testing.TB, responses ...jsonMap) *script {
	return &script{t: t, responses: responses}
}

func (s *script) RoundTrip(req *http.Request) (*http.Response, error) {
	var body []byte
	if req.Body != nil {
		body, _ = io.ReadAll(req.Body)
		req.Body.Close()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.requests = append(s.requests, recordedRequest{
		method: req.Method, url: req.URL.String(), header: req.Header.Clone(), length: req.ContentLength, body: body,
	})
	if len(s.responses) == 0 {
		s.t.Errorf("unexpected request: %s %s", req.Method, req.URL)
		return nil, errors.New("unexpected request")
	}
	r := s.responses[0]
	s.responses = s.responses[1:]
	if r["network_error"] == true {
		return nil, errors.New("connection refused")
	}
	if r["timeout"] == true {
		return nil, timeoutError{}
	}
	header := http.Header{}
	if hs, ok := r["headers"].(jsonMap); ok {
		for k, v := range hs {
			header.Set(k, fmt.Sprint(v))
		}
	}
	var content []byte
	switch b := r["body"].(type) {
	case nil:
	case string:
		content = []byte(b)
	default:
		content = mustJSON(s.t, b)
		if header.Get("Content-Type") == "" {
			header.Set("Content-Type", "application/json")
		}
	}
	return &http.Response{
		StatusCode:    int(r["status"].(float64)),
		Header:        header,
		Body:          io.NopCloser(bytes.NewReader(content)),
		ContentLength: int64(len(content)),
		Request:       req,
	}, nil
}

func (s *script) count() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.requests)
}

func ok200(data any) jsonMap {
	return jsonMap{"status": float64(200), "headers": jsonMap{}, "body": jsonMap{"data": data, "requestId": "req_test"}}
}

func newTestClient(s *script, opts ...Option) *Client {
	all := append([]Option{WithHTTPClient(&http.Client{Transport: s})}, opts...)
	return NewClient(all...)
}

// fakeClock starts at a fixed instant and only advances inside sleep.
type fakeClock struct {
	now    time.Time
	sleeps []time.Duration
}

func installClock(c *Client) *fakeClock {
	f := &fakeClock{now: time.Unix(1_760_000_000, 0)}
	c.now = func() time.Time { return f.now }
	c.sleep = func(ctx context.Context, d time.Duration) error {
		f.sleeps = append(f.sleeps, d)
		f.now = f.now.Add(d)
		return ctx.Err()
	}
	return f
}

// ---------------------------------------------------------------------------------------------
// Field matching: fixture keys are snake_case; Go fields are the wire names in Go case.

var initialisms = map[string]string{
	"id": "ID", "url": "URL", "urls": "URLs", "api": "API", "usd": "USD", "http": "HTTP",
	"r3d": "R3D", "braw": "BRAW", "arri": "ARRI",
}

func goName(snake string) string {
	var b strings.Builder
	for _, part := range strings.Split(snake, "_") {
		if up, ok := initialisms[part]; ok {
			b.WriteString(up)
		} else if part != "" {
			b.WriteString(strings.ToUpper(part[:1]) + part[1:])
		}
	}
	return b.String()
}

func toFloat(v reflect.Value) (float64, bool) {
	switch v.Kind() {
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return float64(v.Int()), true
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return float64(v.Uint()), true
	case reflect.Float32, reflect.Float64:
		return v.Float(), true
	}
	return 0, false
}

// assertMatches checks that actual has every (nested) field listed in expected. Go maps
// (metadata, links, headers) are compared by key, never case-converted. A JSON null matches a nil
// pointer/slice/map or an empty string.
func assertMatches(t testing.TB, path string, actual any, expected any) {
	t.Helper()
	matchValue(t, path, reflect.ValueOf(actual), expected)
}

func matchValue(t testing.TB, path string, v reflect.Value, expected any) {
	t.Helper()
	for v.IsValid() && (v.Kind() == reflect.Pointer || v.Kind() == reflect.Interface) {
		if v.IsNil() {
			if expected != nil {
				t.Errorf("%s: got nil, want %v", path, expected)
			}
			return
		}
		v = v.Elem()
	}
	switch e := expected.(type) {
	case nil:
		if !v.IsValid() {
			return
		}
		switch v.Kind() {
		case reflect.String:
			if v.String() != "" {
				t.Errorf("%s: got %q, want null", path, v.String())
			}
		case reflect.Slice, reflect.Map:
			if !v.IsNil() {
				t.Errorf("%s: got %v, want null", path, v.Interface())
			}
		default:
			t.Errorf("%s: got %v, want null", path, v.Interface())
		}
	case jsonMap:
		switch v.Kind() {
		case reflect.Map:
			for k, ev := range e {
				mv := v.MapIndex(reflect.ValueOf(k))
				if !mv.IsValid() {
					t.Errorf("%s.%s: missing map key", path, k)
					continue
				}
				matchValue(t, path+"."+k, mv, ev)
			}
		case reflect.Struct:
			for k, ev := range e {
				name := goName(k)
				if f := v.FieldByName(name); f.IsValid() {
					matchValue(t, path+"."+k, f, ev)
					continue
				}
				m := v.MethodByName(name)
				if !m.IsValid() && v.CanAddr() {
					m = v.Addr().MethodByName(name)
				}
				if !m.IsValid() || m.Type().NumIn() != 0 || m.Type().NumOut() != 1 {
					t.Errorf("%s.%s: no field or method %s on %s", path, k, name, v.Type())
					continue
				}
				matchValue(t, path+"."+k, m.Call(nil)[0], ev)
			}
		default:
			t.Errorf("%s: got %s, want an object", path, v.Kind())
		}
	case []any:
		if v.Kind() != reflect.Slice {
			t.Errorf("%s: got %s, want a list", path, v.Kind())
			return
		}
		if v.Len() != len(e) {
			t.Errorf("%s: %d items, want %d", path, v.Len(), len(e))
			return
		}
		for i := range e {
			matchValue(t, fmt.Sprintf("%s[%d]", path, i), v.Index(i), e[i])
		}
	case float64:
		f, ok := toFloat(v)
		if !ok || math.Abs(f-e) > 1e-9 {
			t.Errorf("%s: got %v, want %v", path, v, e)
		}
	case string:
		if v.Kind() != reflect.String || v.String() != e {
			t.Errorf("%s: got %v, want %q", path, v, e)
		}
	case bool:
		if v.Kind() != reflect.Bool || v.Bool() != e {
			t.Errorf("%s: got %v, want %v", path, v, e)
		}
	default:
		t.Errorf("%s: unsupported expectation %T", path, expected)
	}
}

func sortedKeys[V any](m map[string]V) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func approxSeconds(d time.Duration, want float64) bool {
	return math.Abs(d.Seconds()-want) < 1e-9
}
