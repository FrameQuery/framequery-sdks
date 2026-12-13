package framequery

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

const jobID = "0b5e6c1e-6f43-4a0e-9d4c-2f7f3c1b9a10"

func jobData(state string, extra jsonMap) jsonMap {
	d := jsonMap{
		"jobId": jobID, "state": state, "status": "X", "processingMode": "all",
		"format": jsonMap{"tier": "standard"}, "metadata": jsonMap{},
		"stages": jsonMap{
			"ingest": jsonMap{"status": "completed"}, "vision": jsonMap{"status": "completed"},
			"transcript": jsonMap{"status": "completed"},
		},
	}
	for k, v := range extra {
		d[k] = v
	}
	return d
}

func TestMissingAPIKeyFailsBeforeAnyRequest(t *testing.T) {
	s := newScript(t)
	c := newTestClient(s)
	_, err := c.Jobs.Get(context.Background(), jobID)
	var e *APIError
	if !errors.As(err, &e) || !errors.Is(err, ErrAuthentication) || e.Status != 0 {
		t.Fatalf("got %v, want a local authentication error", err)
	}
	if !strings.Contains(err.Error(), "FRAMEQUERY_API_KEY") {
		t.Errorf("message %q should name FRAMEQUERY_API_KEY", err)
	}
	if s.count() != 0 {
		t.Errorf("%d requests sent without a key", s.count())
	}
}

func TestAPIKeyFromEnvironment(t *testing.T) {
	t.Setenv(envAPIKey, "fq_env")
	t.Setenv(envBaseURL, "https://example.test/v1/api/")
	s := newScript(t, ok200(jobData("queued", nil)))
	c := newTestClient(s)
	if c.BaseURL() != "https://example.test/v1/api" {
		t.Errorf("base URL = %s", c.BaseURL())
	}
	if _, err := c.Jobs.Get(context.Background(), jobID); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.requests[0].get("Authorization"); got != "Bearer fq_env" {
		t.Errorf("Authorization = %q", got)
	}
	if !strings.HasPrefix(s.requests[0].url, "https://example.test/v1/api/jobs/") {
		t.Errorf("url = %s", s.requests[0].url)
	}
}

func TestKeylessEndpointsNeverSendAKey(t *testing.T) {
	s := newScript(t, ok200(jsonMap{"standard": []any{"mp4"}}))
	c := newTestClient(s, WithAPIKey("fq_x"), WithHeader("Authorization", "Bearer leak"),
		WithHeader("X-API-Key", "leak"), WithHeader("X-Trace", "t1"))
	if _, err := c.Formats.List(context.Background()); err != nil {
		t.Fatal(err)
	}
	r := s.requests[0]
	for _, name := range []string{"Authorization", "X-API-Key"} {
		if _, ok := r.get(name); ok {
			t.Errorf("keyless request carried %s", name)
		}
	}
	if v, _ := r.get("X-Trace"); v != "t1" {
		t.Errorf("default header X-Trace = %q", v)
	}
}

func TestUserAgent(t *testing.T) {
	want := fmt.Sprintf("framequery-go/%s (go %s; %s)", Version, strings.TrimPrefix(runtime.Version(), "go"), runtime.GOOS)
	if userAgent != want || Version != "0.2.0" {
		t.Errorf("user agent %q, want %q", userAgent, want)
	}
}

func processScript(t *testing.T, final jsonMap) *script {
	return newScript(t,
		ok200(jobData("queued", nil)),
		ok200(jobData("processing", nil)),
		ok200(final),
		ok200(jsonMap{"jobId": jobID, "language": "en", "speakers": []any{}, "text": "hi", "segments": []any{}}),
		ok200(jsonMap{"jobId": jobID, "scenes": []any{jsonMap{"index": 0, "startTime": 0, "endTime": 1.5}}}),
	)
}

func TestProcessURL(t *testing.T) {
	s := processScript(t, jobData("completed", nil))
	c := newTestClient(s, WithAPIKey("fq_x"))
	installClock(c)
	var polls int
	res, err := c.Process(context.Background(), "HTTPS://cdn.example.com/a.mp4", &ProcessParams{
		ProcessingMode: ProcessingModeAll, Metadata: map[string]string{"k": "v"},
		OnProgress: func(*Job) { polls++ },
	})
	if err != nil {
		t.Fatal(err)
	}
	if res.Job.State != StateCompleted || res.Transcript == nil || res.Transcript.Text != "hi" ||
		len(res.Scenes) != 1 || res.Scenes[0].EndTime != 1.5 || polls != 2 {
		t.Fatalf("result = %+v (polls %d)", res, polls)
	}
	var body jsonMap
	_ = json.Unmarshal(s.requests[0].body, &body)
	if body["url"] != "HTTPS://cdn.example.com/a.mp4" || body["processingMode"] != "all" {
		t.Errorf("create body = %v", body)
	}
	if !strings.Contains(s.requests[1].url, "include=none") {
		t.Errorf("poll url = %s", s.requests[1].url)
	}
}

func TestProcessSkippedStageIsNil(t *testing.T) {
	final := jobData("completed", jsonMap{"stages": jsonMap{
		"ingest": jsonMap{"status": "completed"}, "vision": jsonMap{"status": "skipped"},
		"transcript": jsonMap{"status": "completed"},
	}})
	s := processScript(t, final)
	c := newTestClient(s, WithAPIKey("fq_x"))
	installClock(c)
	res, err := c.Process(context.Background(), "https://cdn.example.com/a.mp3", nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.Scenes != nil || res.Transcript == nil {
		t.Errorf("scenes = %v, transcript = %v", res.Scenes, res.Transcript)
	}
	if s.count() != 4 {
		t.Errorf("%d requests, want 4 (no scenes call)", s.count())
	}
}

func TestProcessTerminalFailures(t *testing.T) {
	for _, tc := range []struct {
		final     jsonMap
		code      string
		stage     string
		cancelled bool
	}{
		{final: jobData("failed", jsonMap{"error": jsonMap{"code": "VISION_FAILED", "message": "m", "stage": "vision"}}), code: "VISION_FAILED", stage: "vision"},
		{final: jobData("expired", nil), code: "EXPIRED"},
		{final: jobData("cancelled", nil), cancelled: true},
	} {
		s := newScript(t, ok200(jobData("queued", nil)), ok200(tc.final))
		c := newTestClient(s, WithAPIKey("fq_x"))
		installClock(c)
		_, err := c.Process(context.Background(), "https://cdn.example.com/a.mp4", nil)
		if !errors.Is(err, ErrFrameQuery) || errors.Is(err, ErrAPI) {
			t.Errorf("error %v should be a non-API FrameQuery error", err)
		}
		if tc.cancelled {
			var ce *JobCancelledError
			if !errors.As(err, &ce) || ce.Job.State != StateCancelled {
				t.Errorf("got %v, want JobCancelledError", err)
			}
			continue
		}
		var fe *JobFailedError
		if !errors.As(err, &fe) || fe.Code != tc.code || fe.Stage != tc.stage || fe.Job == nil {
			t.Errorf("got %#v, want JobFailedError %s/%s", err, tc.code, tc.stage)
		}
	}
}

func createResponse(extra jsonMap) jsonMap {
	d := jobData("awaiting_upload", jsonMap{
		"uploadUrl":     "https://storage.example/put?sig=1",
		"uploadMethod":  "PUT",
		"uploadHeaders": jsonMap{"Content-Type": "application/octet-stream", "x-goog-if-generation-match": "0"},
	})
	for k, v := range extra {
		d[k] = v
	}
	return ok200(d)
}

func TestCreateUploadsFromBytesReader(t *testing.T) {
	data := sourceBytes(1000)
	s := newScript(t, createResponse(nil), jsonMap{"status": float64(200)})
	c := newTestClient(s, WithAPIKey("fq_x"))
	var progress [][2]int64
	job, err := c.Jobs.Create(context.Background(), bytes.NewReader(data), &CreateJobParams{
		OnUploadProgress: func(sent, total int64) { progress = append(progress, [2]int64{sent, total}) },
	})
	if err != nil {
		t.Fatal(err)
	}
	if job.State != StateAwaitingUpload || job.Upload == nil {
		t.Errorf("job = %+v", job)
	}
	var body jsonMap
	_ = json.Unmarshal(s.requests[0].body, &body)
	if body["fileName"] != "upload.bin" || body["fileSizeBytes"] != float64(1000) || !uuid4.MatchString(body["idempotencyKey"].(string)) {
		t.Errorf("create body = %v", body)
	}
	put := s.requests[1]
	if put.method != http.MethodPut || put.url != "https://storage.example/put?sig=1" || !bytes.Equal(put.body, data) {
		t.Errorf("upload = %s %s (%d bytes)", put.method, put.url, len(put.body))
	}
	if _, ok := put.get("Authorization"); ok {
		t.Error("upload carried Authorization")
	}
	if len(progress) != 1 || progress[0] != [2]int64{1000, 1000} {
		t.Errorf("progress = %v", progress)
	}
}

func TestReplayedCreateWithExpiredURLsReadsTheJob(t *testing.T) {
	for _, state := range []JobState{StateCompleted, StateFailed, StateAwaitingUpload, StateExpired} {
		replay := ok200(jobData("awaiting_upload", jsonMap{"expiresInSeconds": float64(0), "maxUploadBytes": float64(1000)}))
		s := newScript(t, replay, ok200(jobData(string(state), nil)))
		c := newTestClient(s, WithAPIKey("fq_x"))
		job, err := c.Jobs.Create(context.Background(), bytes.NewReader([]byte("x")), &CreateJobParams{IdempotencyKey: "k"})
		if state == StateAwaitingUpload || state == StateExpired {
			var ue *UploadError
			if !errors.As(err, &ue) || !strings.Contains(ue.Error(), "new idempotency key") {
				t.Errorf("%s: err = %v, want UploadError", state, err)
			}
		} else if err != nil || job.State != state {
			t.Errorf("%s: job = %+v, err = %v", state, job, err)
		}
		if len(s.requests) != 2 || s.requests[1].method != http.MethodGet {
			t.Errorf("%s: requests = %+v", state, s.requests)
		}
	}
}

func TestCreateFromFileUsesBaseNameAndUploadsAudioTracksFirst(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "A003_C008.mov")
	if err := os.WriteFile(path, sourceBytes(300), 0o600); err != nil {
		t.Fatal(err)
	}
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	s := newScript(t,
		createResponse(jsonMap{
			"audioTrackUploadUrls": []any{jsonMap{"index": 0, "uploadUrl": "https://storage.example/track0"}},
			"audioUploadHeaders":   jsonMap{"Content-Type": "audio/wav"},
		}),
		jsonMap{"status": float64(200)}, // track
		jsonMap{"status": float64(200)}, // main file
	)
	c := newTestClient(s, WithAPIKey("fq_x"))
	_, err = c.Jobs.Create(context.Background(), f, &CreateJobParams{
		AudioTracks: []AudioTrack{{File: strings.NewReader("lav"), Label: "Host"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	var body jsonMap
	_ = json.Unmarshal(s.requests[0].body, &body)
	tracks := body["audioTracks"].([]any)
	if body["fileName"] != "A003_C008.mov" || tracks[0].(jsonMap)["fileName"] != "upload.bin" || tracks[0].(jsonMap)["label"] != "Host" {
		t.Errorf("create body = %v", body)
	}
	if s.requests[1].url != "https://storage.example/track0" || string(s.requests[1].body) != "lav" {
		t.Errorf("track upload = %s %q", s.requests[1].url, s.requests[1].body)
	}
	if ct, _ := s.requests[1].get("Content-Type"); ct != "audio/wav" {
		t.Errorf("track Content-Type = %q", ct)
	}
	if len(s.requests[2].body) != 300 {
		t.Errorf("main upload %d bytes", len(s.requests[2].body))
	}
}

func TestWaitStopsWhenContextEnds(t *testing.T) {
	s := newScript(t, ok200(jobData("processing", nil)))
	c := newTestClient(s, WithAPIKey("fq_x"))
	ctx, cancel := context.WithCancel(context.Background())
	c.sleep = func(ctx context.Context, d time.Duration) error {
		cancel()
		return sleepContext(ctx, d)
	}
	_, err := c.Jobs.Wait(ctx, jobID, nil)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("got %v, want context.Canceled", err)
	}
}

func TestListStopsWhenHasMoreIsFalseEvenWithACursor(t *testing.T) {
	s := newScript(t, jsonMap{"status": float64(200), "body": jsonMap{
		"data": []any{jsonMap{"jobId": "a"}}, "hasMore": false, "nextCursor": "a",
	}})
	c := newTestClient(s, WithAPIKey("fq_x"))
	n := 0
	c.Jobs.ListAutoPaging(context.Background(), nil)(func(job Job, err error) bool {
		if err != nil {
			t.Fatal(err)
		}
		n++
		return true
	})
	if n != 1 || s.count() != 1 {
		t.Errorf("%d jobs, %d requests", n, s.count())
	}
}

func TestListAutoPagingStopsWhenTheCallerStops(t *testing.T) {
	s := newScript(t, jsonMap{"status": float64(200), "body": jsonMap{
		"data": []any{jsonMap{"jobId": "a"}, jsonMap{"jobId": "b"}}, "hasMore": true, "nextCursor": "b",
	}})
	c := newTestClient(s, WithAPIKey("fq_x"))
	c.Jobs.ListAutoPaging(context.Background(), nil)(func(Job, error) bool { return false })
	if s.count() != 1 {
		t.Errorf("%d requests, want 1", s.count())
	}
}

func TestListAutoPagingYieldsTheErrorLast(t *testing.T) {
	s := newScript(t, jsonMap{"status": float64(404), "body": jsonMap{"error": "x", "code": "NOT_FOUND"}})
	c := newTestClient(s, WithAPIKey("fq_x"))
	var got error
	c.Jobs.ListAutoPaging(context.Background(), nil)(func(_ Job, err error) bool {
		got = err
		return true
	})
	if !errors.Is(got, ErrNotFound) {
		t.Errorf("got %v", got)
	}
}

func TestRetryAfterHTTPDate(t *testing.T) {
	now := time.Date(2026, 10, 13, 12, 0, 0, 0, time.UTC)
	d, ok := parseRetryAfter(now.Add(30*time.Second).Format(http.TimeFormat), now)
	if !ok || d != 30*time.Second {
		t.Errorf("got %v %v", d, ok)
	}
	if _, ok := parseRetryAfter("soon", now); ok {
		t.Error("garbage parsed")
	}
	if _, ok := parseRetryAfter("-1", now); ok {
		t.Error("negative parsed")
	}
}

func TestTimeoutIsAConnectionError(t *testing.T) {
	err := error(connectionError(timeoutError{}))
	if !errors.Is(err, ErrTimeout) || !errors.Is(err, ErrConnection) || !errors.Is(err, ErrAPI) {
		t.Errorf("timeout classification: %v", err)
	}
	var ne interface{ Timeout() bool }
	if !errors.As(err, &ne) {
		t.Error("the transport error is not unwrappable")
	}
}

func TestModelsUnmarshalAndKeepRawJSON(t *testing.T) {
	raw := []byte(`{"jobId":"j1","state":"uploading","someFutureField":{"x":1},"billing":{"tier":"raw","currency":"USD","chargedCents":7.0}}`)
	var job Job
	if err := json.Unmarshal(raw, &job); err != nil {
		t.Fatal(err)
	}
	if job.State != StateAwaitingUpload || job.Billing == nil || *job.Billing.ChargedCents != 7 {
		t.Errorf("job = %+v", job)
	}
	if !bytes.Equal(job.RawJSON(), raw) {
		t.Errorf("raw = %s", job.RawJSON())
	}
	if job.Metadata == nil || job.Links == nil || job.AudioTrackNames == nil {
		t.Error("maps and lists must never be nil")
	}
	if err := json.Unmarshal([]byte(`[1]`), &job); err == nil {
		t.Error("a non-object Job should fail to unmarshal")
	}
	var bj BatchJob
	if err := json.Unmarshal([]byte(`{"index":3,"state":"failed"}`), &bj); err != nil || bj.Index != 3 || bj.State != StateFailed {
		t.Errorf("batch job = %+v, %v", bj, err)
	}
	// Wrong types are treated as absent, never as errors.
	if err := json.Unmarshal([]byte(`{"jobId":5,"metadata":{"a":1,"b":"x"},"durationSeconds":"long"}`), &job); err != nil {
		t.Fatal(err)
	}
	if job.JobID != "" || len(job.Metadata) != 1 || job.DurationSeconds != nil {
		t.Errorf("lenient parse = %+v", job)
	}
}

func TestTranscriptTextRejectsUnknownFormats(t *testing.T) {
	s := newScript(t)
	c := newTestClient(s, WithAPIKey("fq_x"))
	if _, err := c.Jobs.TranscriptText(context.Background(), jobID, "docx", nil); err == nil {
		t.Error("docx accepted")
	}
	if s.count() != 0 {
		t.Error("request sent")
	}
}

func TestRoundChunkSize(t *testing.T) {
	for in, want := range map[int64]int64{1: 256 << 10, 256 << 10: 256 << 10, 5 << 20: 5 << 20, (16 << 20) + 1: (16 << 20) + (256 << 10)} {
		if got := roundChunkSize(in); got != want {
			t.Errorf("roundChunkSize(%d) = %d, want %d", in, got, want)
		}
	}
}

// TestUploadEndToEnd runs Create over real sockets and checks the exact headers storage receives
// (the scripted transport above sits below Go's own header handling).
func TestUploadEndToEnd(t *testing.T) {
	type seen struct {
		method, contentRange string
		header               http.Header
		length               int64
		body                 []byte
	}
	var mu sync.Mutex
	var got []seen
	storage := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		got = append(got, seen{r.Method, r.Header.Get("Content-Range"), r.Header.Clone(), r.ContentLength, body})
		mu.Unlock()
		switch {
		case r.Method == http.MethodPost:
			w.Header().Set("Location", "http://"+r.Host+"/session")
			w.WriteHeader(http.StatusCreated)
		case r.Header.Get("Content-Range") == "bytes 0-262143/300000":
			w.Header().Set("Range", "bytes=0-262143")
			w.WriteHeader(308)
		default:
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer storage.Close()
	var createAuth string
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		createAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(jsonMap{"data": jobData("awaiting_upload", jsonMap{
			"uploadUrl":          storage.URL + "/put?X-Goog-Signature=a",
			"resumableUploadUrl": storage.URL + "/start?X-Goog-Signature=b",
			"uploadHeaders": jsonMap{
				"Content-Type": "application/octet-stream", "x-goog-if-generation-match": "0",
				"x-goog-content-length-range": "0,21474836480",
			},
		})})
	}))
	defer api.Close()

	c := NewClient(WithAPIKey("fq_secret"), WithBaseURL(api.URL), WithHeader("X-Trace", "t"))
	data := sourceBytes(300000)
	_, err := c.Jobs.Create(context.Background(), bytes.NewReader(data), &CreateJobParams{
		FileName: "clip.mp4", ResumableThreshold: 1024, ChunkSize: 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	if createAuth != "Bearer fq_secret" {
		t.Errorf("create Authorization = %q", createAuth)
	}
	if len(got) != 3 {
		t.Fatalf("storage saw %d requests", len(got))
	}
	start, chunk1, chunk2 := got[0], got[1], got[2]
	if start.method != http.MethodPost || start.header.Get("X-Goog-Resumable") != "start" ||
		start.header.Get("X-Goog-If-Generation-Match") != "0" || start.header.Get("Content-Type") != "application/octet-stream" ||
		start.length != 0 {
		t.Errorf("session start = %+v", start)
	}
	if chunk1.contentRange != "bytes 0-262143/300000" || chunk1.length != 262144 || !bytes.Equal(chunk1.body, data[:262144]) {
		t.Errorf("chunk 1 = %s (%d bytes)", chunk1.contentRange, len(chunk1.body))
	}
	if chunk2.contentRange != "bytes 262144-299999/300000" || !bytes.Equal(chunk2.body, data[262144:]) {
		t.Errorf("chunk 2 = %s (%d bytes)", chunk2.contentRange, len(chunk2.body))
	}
	for i, r := range got {
		for _, name := range []string{"Authorization", "X-Api-Key", "Idempotency-Key", "X-Trace", "Cookie"} {
			if r.header.Get(name) != "" {
				t.Errorf("storage request %d carried %s", i, name)
			}
		}
		if !strings.HasPrefix(r.header.Get("User-Agent"), "framequery-go/") {
			t.Errorf("storage request %d User-Agent = %q", i, r.header.Get("User-Agent"))
		}
		if i > 0 && (r.header.Get("Content-Type") != "" || r.header.Get("X-Goog-If-Generation-Match") != "") {
			t.Errorf("chunk %d carried signed headers", i)
		}
	}
}
