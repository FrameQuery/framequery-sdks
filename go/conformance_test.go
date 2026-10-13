package framequery

// Runs every case of every ../conformance/*.json file (DESIGN.md section 14).

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"
)

var covered = []string{
	"errors.json",
	"job_states.json",
	"pagination.json",
	"polling.json",
	"pricing_estimate.json",
	"requests.json",
	"retry.json",
	"transcript_parsing.json",
	"uploads.json",
	"webhooks.json",
}

func TestConformanceEveryFileIsCovered(t *testing.T) {
	paths, err := filepath.Glob(filepath.Join(conformanceDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	var present []string
	for _, p := range paths {
		present = append(present, filepath.Base(p))
	}
	sort.Strings(present)
	if !reflect.DeepEqual(present, covered) {
		t.Fatalf("conformance files %v, covered %v: add a test for every new file", present, covered)
	}
	for _, name := range covered {
		if v := loadFixture(t, name)["version"]; v != float64(1) {
			t.Errorf("%s: version %v, want 1", name, v)
		}
	}
}

// ---------------------------------------------------------------------------------------------
// Calling operations with the fixtures' snake_case arguments

// args hands out fixture arguments and fails the test if any argument is left unused, so a new
// fixture argument cannot be silently ignored.
type args struct {
	t    testing.TB
	m    jsonMap
	used map[string]bool
}

func newArgs(t testing.TB, m any) *args {
	mm, _ := m.(jsonMap)
	return &args{t: t, m: mm, used: map[string]bool{}}
}

func (a *args) has(k string) bool { _, ok := a.m[k]; return ok }

func (a *args) str(k string) string {
	a.used[k] = true
	s, _ := a.m[k].(string)
	return s
}

func (a *args) num(k string) float64 {
	a.used[k] = true
	f, _ := a.m[k].(float64)
	return f
}

func (a *args) strMap(k string) map[string]string {
	a.used[k] = true
	raw, ok := a.m[k].(jsonMap)
	if !ok {
		return nil
	}
	out := map[string]string{}
	for key, v := range raw {
		out[key] = v.(string)
	}
	return out
}

func (a *args) list(k string) []any {
	a.used[k] = true
	l, _ := a.m[k].([]any)
	return l
}

func (a *args) done() {
	a.t.Helper()
	for k := range a.m {
		if !a.used[k] {
			a.t.Fatalf("fixture argument %q is not mapped by the Go adapter", k)
		}
	}
}

func audioTracksArg(t testing.TB, items []any) []AudioTrack {
	var out []AudioTrack
	for _, item := range items {
		a := newArgs(t, item)
		tr := AudioTrack{
			URL: a.str("url"), FileName: a.str("file_name"), Label: a.str("label"),
			SyncMode: a.str("sync_mode"), DownloadToken: a.str("download_token"),
		}
		if a.has("offset_ms") {
			tr.OffsetMs = Ptr(int(a.num("offset_ms")))
		}
		if a.has("per_channel_transcription") {
			a.used["per_channel_transcription"] = true
			tr.PerChannelTranscription = Ptr(a.m["per_channel_transcription"].(bool))
		}
		if a.has("channels") {
			for _, ch := range a.list("channels") {
				tr.Channels = append(tr.Channels, int(ch.(float64)))
			}
		}
		a.done()
		out = append(out, tr)
	}
	return out
}

func callOperation(t testing.TB, c *Client, op string, raw any) (any, error) {
	t.Helper()
	ctx := context.Background()
	a := newArgs(t, raw)
	defer a.done()
	switch op {
	case "jobs.get":
		id := a.str("job_id")
		if a.has("include") {
			return c.Jobs.GetWithParams(ctx, id, &GetJobParams{Include: a.str("include")})
		}
		return c.Jobs.Get(ctx, id)
	case "jobs.cancel":
		return c.Jobs.Cancel(ctx, a.str("job_id"))
	case "jobs.create_from_url":
		u := a.str("url")
		return c.Jobs.CreateFromURL(ctx, u, &CreateFromURLParams{
			FileName: a.str("file_name"), DownloadToken: a.str("download_token"), Provider: a.str("provider"),
			ProcessingMode: ProcessingMode(a.str("processing_mode")), CallbackURL: a.str("callback_url"),
			Metadata: a.strMap("metadata"), AudioTracks: audioTracksArg(t, a.list("audio_tracks")),
			IdempotencyKey: a.str("idempotency_key"),
		})
	case "jobs.create_upload":
		return c.Jobs.CreateUpload(ctx, &CreateUploadParams{
			FileName: a.str("file_name"), FileSizeBytes: int64(a.num("file_size_bytes")),
			ProcessingMode: ProcessingMode(a.str("processing_mode")), CallbackURL: a.str("callback_url"),
			Metadata: a.strMap("metadata"), IdempotencyKey: a.str("idempotency_key"),
		})
	case "jobs.transcript":
		id := a.str("job_id")
		var p *TranscriptParams
		if a.has("track") {
			p = &TranscriptParams{Track: Ptr(int(a.num("track")))}
		}
		if a.has("format") {
			return c.Jobs.TranscriptText(ctx, id, TranscriptFormat(a.str("format")), p)
		}
		return c.Jobs.Transcript(ctx, id, p)
	case "jobs.scenes":
		return c.Jobs.Scenes(ctx, a.str("job_id"))
	case "jobs.list":
		return c.Jobs.List(ctx, listParamsArg(a))
	case "batches.create":
		var clips []BatchClip
		for _, item := range a.list("clips") {
			ca := newArgs(t, item)
			clips = append(clips, BatchClip{
				SourceURL: ca.str("source_url"), FileName: ca.str("file_name"),
				DownloadToken: ca.str("download_token"), Provider: ca.str("provider"), Metadata: ca.strMap("metadata"),
			})
			ca.done()
		}
		return c.Batches.Create(ctx, clips, &CreateBatchParams{
			Mode: BatchMode(a.str("mode")), ProcessingMode: ProcessingMode(a.str("processing_mode")),
			CallbackURL: a.str("callback_url"), Metadata: a.strMap("metadata"), IdempotencyKey: a.str("idempotency_key"),
		})
	case "pricing.get":
		return c.Pricing.Get(ctx)
	case "pricing.estimate":
		return c.Pricing.Estimate(ctx, &EstimateParams{
			DurationSeconds: a.num("duration_seconds"), ProcessingMode: ProcessingMode(a.str("processing_mode")),
			Tier: a.str("tier"), AudioTracks: int(a.num("audio_tracks")), PriorUsageSeconds: int64(a.num("prior_usage_seconds")),
		})
	case "formats.list":
		return c.Formats.List(ctx)
	case "quota.get":
		return c.Quota.Get(ctx)
	case "webhooks.list_deliveries":
		return c.Webhooks.ListDeliveries(ctx, &ListDeliveriesParams{JobID: a.str("job_id")})
	case "webhooks.send_test":
		return c.Webhooks.SendTest(ctx, a.str("url"))
	}
	t.Fatalf("no Go adapter for operation %q", op)
	return nil, nil
}

func listParamsArg(a *args) *ListJobsParams {
	return &ListJobsParams{State: JobState(a.str("state")), Limit: int(a.num("limit")), Cursor: a.str("cursor")}
}

func queryMap(rawURL string) map[string]any {
	u, _ := url.Parse(rawURL)
	out := map[string]any{}
	for k, v := range u.Query() {
		out[k] = v[0]
	}
	return out
}

// ---------------------------------------------------------------------------------------------
// errors.json

var classSentinels = map[string]error{
	"FrameQueryError":          ErrFrameQuery,
	"APIError":                 ErrAPI,
	"InvalidRequestError":      ErrInvalidRequest,
	"AuthenticationError":      ErrAuthentication,
	"InsufficientCreditsError": ErrInsufficientCredits,
	"PermissionDeniedError":    ErrPermissionDenied,
	"NotFoundError":            ErrNotFound,
	"ResultsUnavailableError":  ErrResultsUnavailable,
	"ConflictError":            ErrConflict,
	"ResultsNotReadyError":     ErrResultsNotReady,
	"RateLimitError":           ErrRateLimit,
	"InternalServerError":      ErrInternalServer,
	"APIConnectionError":       ErrConnection,
	"APITimeoutError":          ErrTimeout,
}

// nonAPIErrors builds one value of each non-API error class.
var nonAPIErrors = map[string]func() error{
	"JobFailedError":           func() error { return newJobFailedError(&Job{JobID: "j", State: StateFailed}) },
	"JobCancelledError":        func() error { return &JobCancelledError{Job: &Job{JobID: "j"}} },
	"WaitTimeoutError":         func() error { return &WaitTimeoutError{Job: &Job{JobID: "j"}} },
	"UploadError":              func() error { return &UploadError{Message: "x"} },
	"WebhookVerificationError": func() error { return &WebhookVerificationError{Reason: ReasonInvalidSignature} },
}

func ancestors(tree jsonMap, class string) map[string]bool {
	out := map[string]bool{}
	for c := class; c != ""; {
		out[c] = true
		parent, _ := tree[c].(string)
		c = parent
	}
	return out
}

func isClass(err error, class string) bool {
	switch class {
	case "JobFailedError":
		var e *JobFailedError
		return errors.As(err, &e)
	case "JobCancelledError":
		var e *JobCancelledError
		return errors.As(err, &e)
	case "WaitTimeoutError":
		var e *WaitTimeoutError
		return errors.As(err, &e)
	case "UploadError":
		var e *UploadError
		return errors.As(err, &e)
	case "WebhookVerificationError":
		var e *WebhookVerificationError
		return errors.As(err, &e)
	}
	return errors.Is(err, classSentinels[class])
}

// assertClass checks err is exactly class: it matches the class and its ancestors and no other
// class of the tree.
func assertClass(t testing.TB, tree jsonMap, err error, class string) {
	t.Helper()
	want := ancestors(tree, class)
	for c := range tree {
		if got := isClass(err, c); got != want[c] {
			t.Errorf("%T (%v): matches %s = %v, want %v", err, err, c, got, want[c])
		}
	}
	var apiErr *APIError
	if errors.As(err, &apiErr) && apiErr.Kind() != classSentinels[class] {
		t.Errorf("Kind() = %v, want %v", apiErr.Kind(), classSentinels[class])
	}
}

func TestConformanceErrorClassTree(t *testing.T) {
	tree := loadFixture(t, "errors.json")["class_tree"].(jsonMap)
	for class := range tree {
		if sentinel, ok := classSentinels[class]; ok {
			if class == "FrameQueryError" {
				continue
			}
			assertClass(t, tree, &APIError{kind: sentinel}, class)
		} else if build, ok := nonAPIErrors[class]; ok {
			assertClass(t, tree, build(), class)
		} else {
			t.Errorf("class %s has no Go equivalent", class)
		}
	}
}

func assertRetryAfter(t testing.TB, e *APIError, want any) {
	t.Helper()
	if want == nil {
		if e.HasRetryAfter() {
			t.Errorf("retry_after = %v, want none", e.RetryAfter)
		}
		return
	}
	if !e.HasRetryAfter() || !approxSeconds(e.RetryAfter, want.(float64)) {
		t.Errorf("retry_after = %v (set %v), want %vs", e.RetryAfter, e.HasRetryAfter(), want)
	}
}

func TestConformanceErrors(t *testing.T) {
	fixture := loadFixture(t, "errors.json")
	tree := fixture["class_tree"].(jsonMap)
	for _, tc := range cases(t, fixture, "cases") {
		t.Run(tc["name"].(string), func(t *testing.T) {
			s := newScript(t, jsonMap{"status": tc["status"], "headers": tc["headers"], "body": tc["body"]})
			c := newTestClient(s, WithAPIKey("fq_test"), WithMaxRetries(0))
			_, err := c.Jobs.Get(context.Background(), "0b5e6c1e-6f43-4a0e-9d4c-2f7f3c1b9a10")
			var e *APIError
			if !errors.As(err, &e) {
				t.Fatalf("got %v, want *APIError", err)
			}
			want := tc["expected"].(jsonMap)
			assertClass(t, tree, err, want["class"].(string))
			for _, name := range []string{"status", "code", "message", "doc_url", "param", "request_id"} {
				assertMatches(t, "error", e, jsonMap{name: want[name]})
			}
			assertRetryAfter(t, e, want["retry_after"])
			if extra, ok := want["extra"].(jsonMap); ok {
				assertMatches(t, "error", e, extra)
			}
			if bodyHas, ok := want["body_has"].(jsonMap); ok {
				for k, v := range bodyHas {
					if e.Body[k] != v {
						t.Errorf("body[%s] = %v, want %v", k, e.Body[k], v)
					}
				}
			}
			if !strings.Contains(e.Error(), e.Message) {
				t.Errorf("Error() %q lacks the message", e.Error())
			}
			if s.count() != 1 {
				t.Errorf("%d requests, want 1", s.count())
			}
		})
	}
}

// ---------------------------------------------------------------------------------------------
// job_states.json

func TestConformanceJobStates(t *testing.T) {
	fixture := loadFixture(t, "job_states.json")
	for _, s := range fixture["known_states"].([]any) {
		if !JobState(s.(string)).IsKnown() {
			t.Errorf("%s should be known", s)
		}
	}
	terminal := map[string]bool{}
	for _, s := range fixture["terminal_states"].([]any) {
		terminal[s.(string)] = true
	}
	for _, s := range fixture["known_states"].([]any) {
		if JobState(s.(string)).IsTerminal() != terminal[s.(string)] {
			t.Errorf("%s: IsTerminal() = %v", s, !terminal[s.(string)])
		}
	}
	for _, tc := range cases(t, fixture, "cases") {
		t.Run(tc["name"].(string), func(t *testing.T) {
			raw := mustJSON(t, tc["job"])
			var job Job
			if err := json.Unmarshal(raw, &job); err != nil {
				t.Fatal(err)
			}
			e := tc["expected"].(jsonMap)
			assertMatches(t, "job", job, jsonMap{
				"job_id": e["job_id"], "state": e["state"], "is_terminal": e["is_terminal"],
				"is_complete": e["is_complete"], "status": e["status"], "processing_mode": e["processing_mode"],
			})
			if job.State.IsKnown() != e["known_state"].(bool) {
				t.Errorf("IsKnown() = %v", job.State.IsKnown())
			}
			stages := e["stages"].(jsonMap)
			assertMatches(t, "stages", job.Stages, jsonMap{
				"ingest": jsonMap{"status": stages["ingest"]}, "vision": jsonMap{"status": stages["vision"]},
				"transcript": jsonMap{"status": stages["transcript"]},
			})
			var code, stage any
			if job.Error != nil {
				code, stage = job.Error.Code, job.Error.Stage
				if stage == "" {
					stage = nil
				}
			}
			if code != e["error_code"] || stage != e["error_stage"] {
				t.Errorf("error = %v/%v, want %v/%v", code, stage, e["error_code"], e["error_stage"])
			}
			if !reflect.DeepEqual(job.Metadata, toStringMap(e["metadata"])) {
				t.Errorf("metadata = %v, want %v", job.Metadata, e["metadata"])
			}
			linkKeys := []any{}
			for _, k := range sortedKeys(job.Links) {
				linkKeys = append(linkKeys, k)
			}
			if !reflect.DeepEqual(linkKeys, e["link_keys"]) {
				t.Errorf("link keys = %v, want %v", linkKeys, e["link_keys"])
			}
			if e["billing"] == nil {
				if job.Billing != nil {
					t.Errorf("billing = %+v, want nil", job.Billing)
				}
			} else {
				assertMatches(t, "billing", job.Billing, e["billing"])
			}
			for _, k := range []string{"duration_seconds", "estimated_completion_time_seconds"} {
				if v, ok := e[k]; ok {
					assertMatches(t, "job", job, jsonMap{k: v})
				}
			}
			var rawBack, original any
			_ = json.Unmarshal(job.RawJSON(), &rawBack)
			_ = json.Unmarshal(raw, &original)
			if !reflect.DeepEqual(rawBack, original) {
				t.Errorf("RawJSON() changed the document")
			}
			for _, k := range listOf(e["raw_has_keys"]) {
				if _, ok := rawBack.(jsonMap)[k.(string)]; !ok {
					t.Errorf("RawJSON() lacks %s", k)
				}
			}
		})
	}
}

func toStringMap(v any) map[string]string {
	out := map[string]string{}
	for k, val := range v.(jsonMap) {
		out[k] = val.(string)
	}
	return out
}

func listOf(v any) []any {
	l, _ := v.([]any)
	return l
}

// ---------------------------------------------------------------------------------------------
// pagination.json

func pageResponses(pages []any) []jsonMap {
	var out []jsonMap
	for _, p := range pages {
		pm := p.(jsonMap)
		out = append(out, jsonMap{"status": float64(200), "headers": pm["headers"], "body": pm["body"]})
	}
	return out
}

func TestConformancePagination(t *testing.T) {
	fixture := loadFixture(t, "pagination.json")
	for _, tc := range cases(t, fixture, "cases") {
		pages := tc["pages"].([]any)
		t.Run(tc["name"].(string)+"/auto_paging", func(t *testing.T) {
			s := newScript(t, pageResponses(pages)...)
			c := newTestClient(s, WithAPIKey("fq_test"))
			a := newArgs(t, tc["params"])
			params := listParamsArg(a)
			a.done()
			var ids []any
			c.Jobs.ListAutoPaging(context.Background(), params)(func(job Job, err error) bool {
				if err != nil {
					t.Fatal(err)
				}
				ids = append(ids, job.JobID)
				return true
			})
			if !reflect.DeepEqual(ids, tc["expected_job_ids"]) {
				t.Errorf("ids = %v, want %v", ids, tc["expected_job_ids"])
			}
			if float64(s.count()) != tc["expected_requests"] {
				t.Errorf("%d requests, want %v", s.count(), tc["expected_requests"])
			}
			for i, r := range s.requests {
				if r.method != http.MethodGet || !strings.HasSuffix(strings.Split(r.url, "?")[0], "/jobs") {
					t.Errorf("request %d: %s %s", i, r.method, r.url)
				}
				want := pages[i].(jsonMap)["expected_query"]
				if got := queryMap(r.url); !reflect.DeepEqual(got, want) {
					t.Errorf("request %d query = %v, want %v", i, got, want)
				}
			}
		})
		t.Run(tc["name"].(string)+"/first_page", func(t *testing.T) {
			s := newScript(t, pageResponses(pages)...)
			c := newTestClient(s, WithAPIKey("fq_test"))
			a := newArgs(t, tc["params"])
			page, err := c.Jobs.List(context.Background(), listParamsArg(a))
			a.done()
			if err != nil {
				t.Fatal(err)
			}
			e := tc["expected_first_page"].(jsonMap)
			assertMatches(t, "page", page, jsonMap{
				"has_more": e["has_more"], "next_cursor": e["next_cursor"], "request_id": e["request_id"],
			})
			ids := []any{}
			for _, j := range page.Data {
				ids = append(ids, j.JobID)
			}
			if !reflect.DeepEqual(ids, e["job_ids"]) {
				t.Errorf("first page ids = %v, want %v", ids, e["job_ids"])
			}
			if s.count() != 1 {
				t.Errorf("%d requests, want 1", s.count())
			}
			// Manual paging walks the same jobs as the iterator.
			var walked []any
			for p := page; p != nil; p, err = p.NextPage(context.Background()) {
				for _, j := range p.Data {
					walked = append(walked, j.JobID)
				}
			}
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(walked, tc["expected_job_ids"]) {
				t.Errorf("walked = %v, want %v", walked, tc["expected_job_ids"])
			}
		})
	}
}

// ---------------------------------------------------------------------------------------------
// polling.json

func TestConformancePolling(t *testing.T) {
	fixture := loadFixture(t, "polling.json")
	jobID := fixture["job_id"].(string)
	for _, tc := range cases(t, fixture, "cases") {
		t.Run(tc["name"].(string), func(t *testing.T) {
			var responses []jsonMap
			for _, p := range tc["polls"].([]any) {
				pm := p.(jsonMap)
				if _, isHTTP := pm["status"].(float64); isHTTP {
					responses = append(responses, pm)
				} else {
					responses = append(responses, ok200(pm))
				}
			}
			s := newScript(t, responses...)
			c := newTestClient(s, WithAPIKey("fq_test"))
			clock := installClock(c)
			progress := 0
			opts := &WaitOptions{OnProgress: func(*Job) { progress++ }}
			a := newArgs(t, tc["options"])
			if a.has("timeout") {
				opts.Timeout = secondsToDuration(a.num("timeout"))
			}
			if a.has("poll_interval") {
				opts.PollInterval = secondsToDuration(a.num("poll_interval"))
			}
			a.done()
			job, err := c.Jobs.Wait(context.Background(), jobID, opts)

			e := tc["expected"].(jsonMap)
			if float64(s.count()) != e["polls"] {
				t.Errorf("%d polls, want %v", s.count(), e["polls"])
			}
			for i, r := range s.requests {
				path := strings.Split(r.url, "?")[0]
				if r.method != http.MethodGet || !strings.HasSuffix(path, "/jobs/"+jobID) {
					t.Errorf("poll %d: %s %s", i, r.method, r.url)
				}
				if q := queryMap(r.url); !reflect.DeepEqual(q, map[string]any{"include": "none"}) {
					t.Errorf("poll %d query = %v", i, q)
				}
			}
			wantSleeps := e["sleeps"].([]any)
			if len(clock.sleeps) != len(wantSleeps) {
				t.Fatalf("sleeps = %v, want %v", clock.sleeps, wantSleeps)
			}
			for i, d := range clock.sleeps {
				if !approxSeconds(d, wantSleeps[i].(float64)) {
					t.Errorf("sleep %d = %v, want %vs", i, d, wantSleeps[i])
				}
			}
			if float64(progress) != e["progress_calls"] {
				t.Errorf("%d progress calls, want %v", progress, e["progress_calls"])
			}
			if e["result"] == "returned" {
				if err != nil {
					t.Fatalf("Wait: %v", err)
				}
				if string(job.State) != e["final_state"] {
					t.Errorf("state = %s, want %v", job.State, e["final_state"])
				}
				return
			}
			want := e["result"].(jsonMap)
			assertErrorClass(t, err, want["error_class"].(string))
			if last, ok := want["last_state"]; ok {
				var wt *WaitTimeoutError
				if !errors.As(err, &wt) || string(wt.Job.State) != last {
					t.Errorf("last job = %+v, want state %v", wt, last)
				}
			}
		})
	}
}

var errorsTree jsonMap

func assertErrorClass(t testing.TB, err error, class string) {
	t.Helper()
	if errorsTree == nil {
		errorsTree = loadFixture(t, "errors.json")["class_tree"].(jsonMap)
	}
	if err == nil {
		t.Fatalf("no error, want %s", class)
	}
	if !isClass(err, class) {
		t.Fatalf("got %T %v, want %s", err, err, class)
	}
	assertClass(t, errorsTree, err, class)
}

// ---------------------------------------------------------------------------------------------
// pricing_estimate.json

func TestConformancePricing(t *testing.T) {
	fixture := loadFixture(t, "pricing_estimate.json")
	t.Run("pricing_get_is_keyless", func(t *testing.T) {
		p := fixture["pricing"].(jsonMap)
		s := newScript(t, jsonMap{"status": float64(200), "headers": jsonMap{}, "body": p["response"]})
		c := newTestClient(s) // no API key at all
		pricing, err := c.Pricing.Get(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := s.requests[0].get("Authorization"); ok || p["auth"] != false {
			t.Error("pricing.get sent Authorization")
		}
		if !strings.HasSuffix(s.requests[0].url, "/pricing") {
			t.Errorf("url = %s", s.requests[0].url)
		}
		assertMatches(t, "pricing", pricing, p["expected"])
	})
	for _, tc := range cases(t, fixture, "estimates") {
		t.Run(tc["name"].(string), func(t *testing.T) {
			s := newScript(t, jsonMap{"status": float64(200), "headers": jsonMap{}, "body": tc["response"]})
			c := newTestClient(s, WithAPIKey("fq_should_not_be_sent"))
			est, err := callOperation(t, c, "pricing.estimate", tc["args"])
			if err != nil {
				t.Fatal(err)
			}
			r := s.requests[0]
			if !strings.HasSuffix(strings.Split(r.url, "?")[0], "/pricing/estimate") {
				t.Errorf("url = %s", r.url)
			}
			if q := queryMap(r.url); !reflect.DeepEqual(q, tc["expected_query"]) {
				t.Errorf("query = %v, want %v", q, tc["expected_query"])
			}
			if _, ok := r.get("Authorization"); ok {
				t.Error("estimate sent Authorization")
			}
			assertMatches(t, "estimate", est, tc["expected"])
		})
	}
	for _, tc := range cases(t, fixture, "errors") {
		t.Run(tc["name"].(string), func(t *testing.T) {
			s := newScript(t, jsonMap{"status": tc["status"], "headers": jsonMap{}, "body": tc["response"]})
			c := newTestClient(s)
			_, err := callOperation(t, c, "pricing.estimate", tc["args"])
			if q := queryMap(s.requests[0].url); !reflect.DeepEqual(q, tc["expected_query"]) {
				t.Errorf("query = %v, want %v", q, tc["expected_query"])
			}
			want := tc["expected"].(jsonMap)
			assertErrorClass(t, err, want["error_class"].(string))
			var e *APIError
			errors.As(err, &e)
			if e.Param != want["param"] {
				t.Errorf("param = %q, want %v", e.Param, want["param"])
			}
		})
	}
}

// ---------------------------------------------------------------------------------------------
// requests.json

var uuid4 = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

func TestConformanceRequests(t *testing.T) {
	fixture := loadFixture(t, "requests.json")
	apiKey := fixture["api_key"].(string)
	baseURL := fixture["base_url"].(string)
	base, _ := url.Parse(baseURL)
	for _, tc := range cases(t, fixture, "cases") {
		t.Run(tc["name"].(string), func(t *testing.T) {
			s := newScript(t, tc["response"].(jsonMap))
			c := newTestClient(s, WithAPIKey(apiKey), WithBaseURL(baseURL))
			result, err := callOperation(t, c, tc["operation"].(string), tc["args"])
			if err != nil {
				t.Fatal(err)
			}
			if s.count() != 1 {
				t.Fatalf("%d requests, want 1", s.count())
			}
			r := s.requests[0]
			spec := tc["request"].(jsonMap)
			u, _ := url.Parse(r.url)
			if r.method != spec["method"] || u.Path != base.Path+spec["path"].(string) {
				t.Errorf("request = %s %s, want %v %v", r.method, u.Path, spec["method"], spec["path"])
			}
			if q := queryMap(r.url); !reflect.DeepEqual(q, spec["query"]) {
				t.Errorf("query = %v, want %v", q, spec["query"])
			}
			var body any
			var bodyKey any
			if len(r.body) > 0 {
				if err := json.Unmarshal(r.body, &body); err != nil {
					t.Fatalf("body is not JSON: %s", r.body)
				}
				if m, ok := body.(jsonMap); ok {
					bodyKey = m["idempotencyKey"]
					delete(m, "idempotencyKey")
				}
			}
			if !reflect.DeepEqual(body, spec["body"]) {
				t.Errorf("body = %s, want %s", mustJSON(t, body), mustJSON(t, spec["body"]))
			}
			auth, hasAuth := r.get("Authorization")
			if spec["auth"] == true && auth != "Bearer "+apiKey {
				t.Errorf("Authorization = %q", auth)
			}
			if spec["auth"] == false && hasAuth {
				t.Errorf("keyless request sent Authorization")
			}
			header, hasHeader := r.get("Idempotency-Key")
			switch spec["idempotency"] {
			case "auto":
				if !uuid4.MatchString(header) || bodyKey != header {
					t.Errorf("idempotency header %q, body %v: want equal UUIDv4s", header, bodyKey)
				}
			case "explicit":
				if header != spec["idempotency_key"] || bodyKey != header {
					t.Errorf("idempotency header %q, body %v, want %v", header, bodyKey, spec["idempotency_key"])
				}
			default:
				if hasHeader || bodyKey != nil {
					t.Errorf("unexpected idempotency key %q / %v", header, bodyKey)
				}
			}
			if ua, _ := r.get("User-Agent"); !strings.HasPrefix(ua, "framequery-go/") {
				t.Errorf("User-Agent = %q", ua)
			}

			expected := tc["expected_result"].(jsonMap)
			switch res := result.(type) {
			case string:
				if res != expected["text"] {
					t.Errorf("text = %q, want %q", res, expected["text"])
				}
			case []Scene:
				assertMatches(t, "scenes", res, expected["scenes"])
			case []WebhookDelivery:
				assertMatches(t, "deliveries", res, expected["deliveries"])
			default:
				assertMatches(t, "result", res, expected)
			}
		})
	}
}

// ---------------------------------------------------------------------------------------------
// retry.json

func TestConformanceRetryDefaults(t *testing.T) {
	d := loadFixture(t, "retry.json")["defaults"].(jsonMap)
	if d["max_retries"] != float64(DefaultMaxRetries) || d["initial_backoff_seconds"] != initialBackoff ||
		d["max_backoff_seconds"] != maxBackoff || d["jitter"] != backoffJitter ||
		d["max_retry_after_seconds"] != maxRetryAfter.Seconds() {
		t.Errorf("retry defaults differ from the fixture: %v", d)
	}
	if NewClient().MaxRetries() != DefaultMaxRetries {
		t.Error("NewClient does not default to DefaultMaxRetries")
	}
}

func resolveBodies(v any, bodies jsonMap) any {
	switch x := v.(type) {
	case string:
		if strings.HasPrefix(x, "$") {
			return bodies[x[1:]]
		}
	case jsonMap:
		out := jsonMap{}
		for k, val := range x {
			out[k] = resolveBodies(val, bodies)
		}
		return out
	}
	return v
}

func TestConformanceRetry(t *testing.T) {
	fixture := loadFixture(t, "retry.json")
	bodies := fixture["bodies"].(jsonMap)
	for _, tc := range cases(t, fixture, "cases") {
		t.Run(tc["name"].(string), func(t *testing.T) {
			var responses []jsonMap
			for _, r := range tc["responses"].([]any) {
				responses = append(responses, resolveBodies(r, bodies).(jsonMap))
			}
			s := newScript(t, responses...)
			opts := []Option{WithAPIKey("fq_test")}
			if co, ok := tc["client"].(jsonMap); ok {
				a := newArgs(t, co)
				if a.has("max_retries") {
					opts = append(opts, WithMaxRetries(int(a.num("max_retries"))))
				}
				a.done()
			}
			c := newTestClient(s, opts...)
			clock := installClock(c)
			_, err := callOperation(t, c, tc["operation"].(string), tc["args"])

			e := tc["expected"].(jsonMap)
			if float64(s.count()) != e["attempts"] {
				t.Errorf("%d attempts, want %v", s.count(), e["attempts"])
			}
			delays := e["delays"].([]any)
			if len(clock.sleeps) != len(delays) {
				t.Fatalf("sleeps = %v, want %v", clock.sleeps, delays)
			}
			for i, d := range clock.sleeps {
				w := delays[i].(jsonMap)
				if exact, ok := w["exact"].(float64); ok {
					if !approxSeconds(d, exact) {
						t.Errorf("delay %d = %v, want %vs", i, d, exact)
					}
				} else if s := d.Seconds(); s < w["min"].(float64)-1e-9 || s > w["max"].(float64)+1e-9 {
					t.Errorf("delay %d = %v, want [%v, %v]", i, d, w["min"], w["max"])
				}
			}
			if e["result"] == "ok" {
				if err != nil {
					t.Fatalf("got %v, want success", err)
				}
			} else {
				want := e["result"].(jsonMap)
				assertErrorClass(t, err, want["error_class"].(string))
				var apiErr *APIError
				errors.As(err, &apiErr)
				if want["code"] == nil && apiErr.Code != "" || want["code"] != nil && apiErr.Code != want["code"] {
					t.Errorf("code = %q, want %v", apiErr.Code, want["code"])
				}
				if ra, ok := want["retry_after"]; ok {
					assertRetryAfter(t, apiErr, ra)
				}
			}
			if e["same_idempotency_key"] == true {
				keys := map[string]bool{}
				for i, r := range s.requests {
					h, _ := r.get("Idempotency-Key")
					var body jsonMap
					_ = json.Unmarshal(r.body, &body)
					if h == "" || body["idempotencyKey"] != h {
						t.Errorf("attempt %d: header %q, body key %v", i, h, body["idempotencyKey"])
					}
					keys[h] = true
				}
				if len(keys) != 1 {
					t.Errorf("idempotency keys differ across attempts: %v", keys)
				}
				if want, ok := e["idempotency_key"].(string); ok && !keys[want] {
					t.Errorf("idempotency keys %v, want %q", keys, want)
				}
			}
		})
	}
}

// ---------------------------------------------------------------------------------------------
// transcript_parsing.json

func TestConformanceTranscriptParsing(t *testing.T) {
	fixture := loadFixture(t, "transcript_parsing.json")
	for _, tc := range cases(t, fixture, "transcripts") {
		t.Run(tc["name"].(string), func(t *testing.T) {
			var tr Transcript
			if err := json.Unmarshal(mustJSON(t, tc["data"]), &tr); err != nil {
				t.Fatal(err)
			}
			assertMatches(t, "transcript", tr, tc["expected"])
		})
	}
	for _, tc := range cases(t, fixture, "scenes") {
		t.Run(tc["name"].(string), func(t *testing.T) {
			var data struct {
				Scenes []Scene `json:"scenes"`
			}
			if err := json.Unmarshal(mustJSON(t, tc["data"]), &data); err != nil {
				t.Fatal(err)
			}
			if data.Scenes == nil {
				data.Scenes = []Scene{}
			}
			assertMatches(t, "scenes", data.Scenes, tc["expected"])
		})
	}
}

// ---------------------------------------------------------------------------------------------
// uploads.json

func sourceBytes(n int) []byte {
	b := make([]byte, n)
	for i := range b {
		b[i] = byte(i % 251)
	}
	return b
}

// shortReader is a non-seekable reader that returns short reads.
type shortReader struct{ data []byte }

func (r *shortReader) Read(p []byte) (int, error) {
	if len(r.data) == 0 {
		return 0, io.EOF
	}
	n := min(len(p), 97, len(r.data))
	copy(p, r.data[:n])
	r.data = r.data[n:]
	return n, nil
}

func makeSource(t *testing.T, kind string, data []byte) (io.Reader, func()) {
	switch kind {
	case "bytes_reader":
		return bytes.NewReader(data), func() {}
	case "section_reader":
		return io.NewSectionReader(bytes.NewReader(append([]byte("prefix"), data...)), 6, int64(len(data))), func() {}
	case "os_file", "os_file_at_offset":
		prefix := []byte{}
		if kind == "os_file_at_offset" {
			prefix = []byte("0123456")
		}
		path := filepath.Join(t.TempDir(), "source.mp4")
		if err := os.WriteFile(path, append(prefix, data...), 0o600); err != nil {
			t.Fatal(err)
		}
		f, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.Seek(int64(len(prefix)), io.SeekStart); err != nil {
			t.Fatal(err)
		}
		return f, func() { f.Close() }
	case "short_reader":
		return &shortReader{data: data}, func() {}
	case "pipe":
		pr, pw := io.Pipe()
		go func() {
			for i := 0; i < len(data); i += 333 {
				if _, err := pw.Write(data[i:min(i+333, len(data))]); err != nil {
					return
				}
			}
			pw.Close()
		}()
		return pr, func() { pr.Close() }
	}
	t.Fatalf("unknown source kind %s", kind)
	return nil, nil
}

func TestConformanceUploads(t *testing.T) {
	fixture := loadFixture(t, "uploads.json")
	sessionURL := fixture["session_url"].(string)
	for _, tc := range cases(t, fixture, "cases") {
		kinds := []string{"bytes_reader", "section_reader", "os_file", "os_file_at_offset"}
		if tc["source"] == "stream" {
			kinds = []string{"short_reader", "pipe"}
		}
		for _, kind := range kinds {
			t.Run(tc["name"].(string)+"/"+kind, func(t *testing.T) {
				data := sourceBytes(int(tc["file_size"].(float64)))
				target := jsonMap{}
				for k, v := range fixture["target"].(jsonMap) {
					target[k] = v
				}
				if o, ok := tc["target_override"].(jsonMap); ok {
					for k, v := range o {
						target[k] = v
					}
				}
				var responses []jsonMap
				for _, r := range tc["responses"].([]any) {
					responses = append(responses, r.(jsonMap))
				}
				s := newScript(t, responses...)
				// The API key and default headers must never reach storage.
				c := newTestClient(s, WithAPIKey("fq_leak"), WithHeader("Authorization", "Bearer leak"),
					WithHeader("X-API-Key", "leak"))
				clock := installClock(c)
				reader, cleanup := makeSource(t, kind, data)
				defer cleanup()
				src, err := openSource(reader, 0)
				if err != nil {
					t.Fatal(err)
				}
				if src.seekable() != (tc["source"] == "seekable") {
					t.Fatalf("seekable = %v for %s", src.seekable(), kind)
				}
				var progress [][2]int64
				resumable, _ := target["resumableUploadUrl"].(string)
				err = c.upload(context.Background(), target["uploadUrl"].(string), resumable,
					toStringMap(target["uploadHeaders"]), src, int64(tc["chunk_size"].(float64)),
					int64(tc["threshold"].(float64)), func(sent, total int64) {
						progress = append(progress, [2]int64{sent, total})
					})

				expected := tc["expected_requests"].([]any)
				if s.count() != len(expected) {
					t.Fatalf("%d requests, want %d: %+v", s.count(), len(expected), s.requests)
				}
				for i, raw := range expected {
					spec := raw.(jsonMap)
					r := s.requests[i]
					if r.method != spec["method"] || r.url != spec["url"] {
						t.Errorf("request %d = %s %s, want %v %v", i, r.method, r.url, spec["method"], spec["url"])
					}
					for name, want := range spec["headers"].(jsonMap) {
						got, ok := r.get(name)
						if strings.EqualFold(name, "Content-Length") {
							got, ok = strconv.FormatInt(r.length, 10), r.length >= 0
						}
						if !ok || got != want {
							t.Errorf("request %d header %s = %q, want %q", i, name, got, want)
						}
					}
					bounds := spec["body"].([]any)
					start, end := int(bounds[0].(float64)), int(bounds[1].(float64))
					if !bytes.Equal(r.body, data[start:end]) {
						t.Errorf("request %d body: %d bytes, want [%d, %d)", i, len(r.body), start, end)
					}
					for _, name := range fixture["absent_headers"].([]any) {
						if _, ok := r.get(name.(string)); ok {
							t.Errorf("request %d carries %s", i, name)
						}
					}
					if r.url == sessionURL {
						for _, name := range fixture["session_absent_headers"].([]any) {
							if _, ok := r.get(name.(string)); ok {
								t.Errorf("session request %d carries %s", i, name)
							}
						}
					}
					if ua, _ := r.get("User-Agent"); !strings.HasPrefix(ua, "framequery-go/") {
						t.Errorf("request %d User-Agent = %q", i, ua)
					}
				}
				e := tc["expected"].(jsonMap)
				windows := e["sleeps"].([]any)
				if len(clock.sleeps) != len(windows) {
					t.Errorf("sleeps = %v, want %v", clock.sleeps, windows)
				}
				for i, d := range clock.sleeps {
					if i >= len(windows) {
						break
					}
					w := windows[i].(jsonMap)
					if s := d.Seconds(); s < w["min"].(float64)-1e-9 || s > w["max"].(float64)+1e-9 {
						t.Errorf("sleep %d = %v, want [%v, %v]", i, d, w["min"], w["max"])
					}
				}
				var wantProgress [][2]int64
				for _, p := range e["progress"].([]any) {
					pair := p.([]any)
					total := int64(-1)
					if pair[1] != nil {
						total = int64(pair[1].(float64))
					}
					wantProgress = append(wantProgress, [2]int64{int64(pair[0].(float64)), total})
				}
				if !reflect.DeepEqual(progress, wantProgress) {
					t.Errorf("progress = %v, want %v", progress, wantProgress)
				}
				if e["result"] == "ok" {
					if err != nil {
						t.Fatalf("upload: %v", err)
					}
					return
				}
				want := e["result"].(jsonMap)
				assertErrorClass(t, err, want["error_class"].(string))
				var ue *UploadError
				errors.As(err, &ue)
				if float64(ue.Status) != want["status"] {
					t.Errorf("status = %d, want %v", ue.Status, want["status"])
				}
			})
		}
	}
}

// ---------------------------------------------------------------------------------------------
// webhooks.json

func TestConformanceWebhooks(t *testing.T) {
	fixture := loadFixture(t, "webhooks.json")
	if fixture["tolerance_seconds"] != DefaultWebhookTolerance.Seconds() {
		t.Errorf("default tolerance %v, fixture %v", DefaultWebhookTolerance, fixture["tolerance_seconds"])
	}
	defer func(orig func() time.Time) { webhookNow = orig }(webhookNow)
	for _, tc := range cases(t, fixture, "cases") {
		for _, via := range []string{"function", "client"} {
			t.Run(tc["name"].(string)+"/"+via, func(t *testing.T) {
				now := time.Unix(int64(tc["now"].(float64)), 0)
				webhookNow = func() time.Time { return now }
				payload := []byte(tc["payload"].(string))
				header := http.Header{}
				for k, v := range tc["headers"].(jsonMap) {
					header[k] = []string{v.(string)} // keep the fixture's casing
				}
				secret := tc["secret"].(string)
				verify := func() error { return VerifyWebhook(payload, header, secret) }
				unwrap := func() (*WebhookEvent, error) { return UnwrapWebhook(payload, header, secret) }
				if via == "client" {
					c := NewClient(WithWebhookSecret(secret)) // no API key needed
					verify = func() error { return c.Webhooks.Verify(payload, header) }
					unwrap = func() (*WebhookEvent, error) { return c.Webhooks.Unwrap(payload, header) }
				}
				e := tc["expected"].(jsonMap)
				if e["valid"] == true {
					if err := verify(); err != nil {
						t.Fatalf("verify: %v", err)
					}
					event, err := unwrap()
					if err != nil {
						t.Fatalf("unwrap: %v", err)
					}
					if event.Type != e["event_type"] || event.ID != e["event_id"] || event.Data.JobID != e["job_id"] {
						t.Errorf("event = %s/%s/%s, want %v/%v/%v", event.Type, event.ID, event.Data.JobID,
							e["event_type"], e["event_id"], e["job_id"])
					}
					return
				}
				_, unwrapErr := unwrap()
				for name, err := range map[string]error{"verify": verify(), "unwrap": unwrapErr} {
					var we *WebhookVerificationError
					if !errors.As(err, &we) {
						t.Fatalf("%s: got %v, want WebhookVerificationError", name, err)
					}
					if we.Reason != e["reason"] {
						t.Errorf("%s: reason = %s, want %v", name, we.Reason, e["reason"])
					}
					assertErrorClass(t, err, "WebhookVerificationError")
				}
			})
		}
	}
}
