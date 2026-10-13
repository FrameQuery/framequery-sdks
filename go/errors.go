package framequery

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// Error classes (DESIGN.md section 6). Every error the SDK returns matches [ErrFrameQuery] with
// [errors.Is]; every failed API call is an [*APIError] that also matches its class sentinel and
// the class's ancestors:
//
//	ErrFrameQuery
//	└── ErrAPI                   *APIError: any failed API call
//	    ├── ErrInvalidRequest     400 / 413 / 415 / 422 (Param names the field)
//	    ├── ErrAuthentication     401, or no API key configured
//	    ├── ErrInsufficientCredits 402
//	    ├── ErrPermissionDenied   403
//	    ├── ErrNotFound           404 NOT_FOUND
//	    ├── ErrResultsUnavailable 404 RESULTS_UNAVAILABLE: stop polling
//	    ├── ErrConflict           409 (JOB_NOT_CANCELLABLE, IDEMPOTENCY_IN_PROGRESS)
//	    ├── ErrResultsNotReady    409 RESULTS_NOT_READY: retry later
//	    ├── ErrRateLimit          429
//	    ├── ErrInternalServer     5xx
//	    └── ErrConnection         no HTTP response
//	        └── ErrTimeout        the request timed out
//
// The non-API errors are types: [*JobFailedError], [*JobCancelledError], [*WaitTimeoutError],
// [*UploadError] and [*WebhookVerificationError].
var (
	ErrFrameQuery          = errors.New("framequery: error")
	ErrAPI                 = errors.New("framequery: API error")
	ErrInvalidRequest      = errors.New("framequery: invalid request")
	ErrAuthentication      = errors.New("framequery: authentication error")
	ErrInsufficientCredits = errors.New("framequery: insufficient credits")
	ErrPermissionDenied    = errors.New("framequery: permission denied")
	ErrNotFound            = errors.New("framequery: not found")
	ErrResultsUnavailable  = errors.New("framequery: results unavailable")
	ErrConflict            = errors.New("framequery: conflict")
	ErrResultsNotReady     = errors.New("framequery: results not ready")
	ErrRateLimit           = errors.New("framequery: rate limited")
	ErrInternalServer      = errors.New("framequery: internal server error")
	ErrConnection          = errors.New("framequery: connection error")
	ErrTimeout             = errors.New("framequery: request timed out")
)

const errorDocsURL = "https://framequery.com/docs/errors#"

// APIError is a failed API call. Use [errors.As] to read the details and [errors.Is] with a
// class sentinel ([ErrRateLimit], [ErrNotFound], ...) to branch on the class.
type APIError struct {
	// Status is the HTTP status, or 0 when there was no response.
	Status int
	// Code is the stable error code ("RATE_LIMITED", ...), or "" when the body had none.
	Code string
	// Message is the human-readable message (body "error", else "HTTP <status>").
	Message string
	// DocURL documents the code.
	DocURL string
	// Param names the request field that is wrong (JSON path), when one is.
	Param string
	// RequestID identifies the request for support (body requestId, else X-Request-Id).
	RequestID string
	// RetryAfter is the server's Retry-After, or 0 when absent (see [APIError.HasRetryAfter]).
	RetryAfter time.Duration
	// Body is the decoded JSON error body, or nil. Extra fields (maxUploadBytes, jobId, ...)
	// are readable here.
	Body map[string]any
	// Header holds the response headers (nil when there was no response).
	Header http.Header

	// ResultsUnavailable / ResultsNotReady details (DESIGN.md section 6.2).
	Reason      string // RESULTS_UNAVAILABLE: processing_mode, no_audio, track_failed, ...
	State       string // job state when the error was raised
	Stage       string // ingest, vision or transcript
	StageStatus string // stage status
	ErrorCode   string // RESULTS_UNAVAILABLE with reason stage_failed / track_failed
	TrackIndex  *int   // RESULTS_UNAVAILABLE with reason track_failed

	kind          error
	retryAfterSet bool
	cause         error
}

// Error implements error.
func (e *APIError) Error() string {
	var b strings.Builder
	b.WriteString("framequery: ")
	b.WriteString(e.Message)
	var parts []string
	if e.Status != 0 {
		parts = append(parts, "status "+strconv.Itoa(e.Status))
	}
	if e.Code != "" {
		parts = append(parts, "code "+e.Code)
	}
	if e.RequestID != "" {
		parts = append(parts, "request "+e.RequestID)
	}
	if len(parts) > 0 {
		b.WriteString(" (")
		b.WriteString(strings.Join(parts, ", "))
		b.WriteString(")")
	}
	return b.String()
}

// Kind returns the most specific class sentinel ([ErrRateLimit], [ErrTimeout], ...), or
// [ErrAPI] for an unknown code and status.
func (e *APIError) Kind() error { return e.kind }

// HasRetryAfter reports whether the response carried a usable Retry-After header.
func (e *APIError) HasRetryAfter() bool { return e.retryAfterSet }

// Is matches the class sentinel, its ancestors, [ErrAPI] and [ErrFrameQuery].
func (e *APIError) Is(target error) bool {
	switch target {
	case ErrFrameQuery, ErrAPI:
		return true
	case nil:
		return false
	}
	if target == e.kind {
		return true
	}
	return target == ErrConnection && e.kind == ErrTimeout
}

// Unwrap returns the transport error behind a connection error, if any.
func (e *APIError) Unwrap() error { return e.cause }

// JobFailedError is returned by [Client.Process] when the job ended "failed" or "expired".
// Completed stages stay readable: c.Jobs.Transcript(ctx, err.Job.JobID, nil) still works.
type JobFailedError struct {
	Job   *Job
	Code  string // job.error.code ("VISION_FAILED", ...), "EXPIRED" for an expired job
	Stage string // the failing stage, when known
}

func newJobFailedError(job *Job) *JobFailedError {
	e := &JobFailedError{Job: job}
	if job.Error != nil {
		e.Code = job.Error.Code
		e.Stage = job.Error.Stage
	} else if job.State == StateExpired {
		e.Code = "EXPIRED"
	}
	return e
}

func (e *JobFailedError) Error() string {
	msg := fmt.Sprintf("framequery: job %s %s", e.Job.JobID, e.Job.State)
	if e.Code != "" {
		msg += " (" + e.Code + ")"
	}
	if e.Job.Error != nil && e.Job.Error.Message != "" {
		msg += ": " + e.Job.Error.Message
	}
	return msg
}

// Is matches [ErrFrameQuery].
func (e *JobFailedError) Is(target error) bool { return target == ErrFrameQuery }

// JobCancelledError is returned by [Client.Process] when the job was cancelled.
type JobCancelledError struct {
	Job *Job
}

func (e *JobCancelledError) Error() string {
	return fmt.Sprintf("framequery: job %s was cancelled", e.Job.JobID)
}

// Is matches [ErrFrameQuery].
func (e *JobCancelledError) Is(target error) bool { return target == ErrFrameQuery }

// WaitTimeoutError is returned by [JobsService.Wait] and [Client.Process] when the deadline
// passed. Job is the last Job seen.
type WaitTimeoutError struct {
	Job     *Job
	Timeout time.Duration
}

func (e *WaitTimeoutError) Error() string {
	state := string(e.Job.State)
	if state == "" {
		state = "unknown"
	}
	return fmt.Sprintf("framequery: job %s still %s after %s", e.Job.JobID, state, e.Timeout)
}

// Is matches [ErrFrameQuery].
func (e *WaitTimeoutError) Is(target error) bool { return target == ErrFrameQuery }

// UploadError is returned when the direct upload to Google Cloud Storage failed.
type UploadError struct {
	Message string
	// Status is the last HTTP status from storage, or 0 when storage never answered.
	Status int
	// Offset is the byte offset the upload had reached.
	Offset int64
	// Err is the underlying transport or read error, if any.
	Err error
}

func (e *UploadError) Error() string { return "framequery: " + e.Message }

// Unwrap returns the underlying transport or read error.
func (e *UploadError) Unwrap() error { return e.Err }

// Is matches [ErrFrameQuery].
func (e *UploadError) Is(target error) bool { return target == ErrFrameQuery }

// Webhook verification failure reasons ([WebhookVerificationError.Reason]).
const (
	ReasonMissingHeader    = "missing_header"
	ReasonInvalidTimestamp = "invalid_timestamp"
	ReasonTimestampTooOld  = "timestamp_too_old"
	ReasonTimestampTooNew  = "timestamp_too_new"
	ReasonInvalidSecret    = "invalid_secret"
	ReasonInvalidSignature = "invalid_signature"
	ReasonInvalidPayload   = "invalid_payload"
)

// WebhookVerificationError is returned when a webhook delivery is not genuine.
type WebhookVerificationError struct {
	// Reason is one of the Reason* constants.
	Reason  string
	Message string
}

func (e *WebhookVerificationError) Error() string { return "framequery: " + e.Message }

// Is matches [ErrFrameQuery].
func (e *WebhookVerificationError) Is(target error) bool { return target == ErrFrameQuery }

// ---------------------------------------------------------------------------------------------
// Response -> error mapping (DESIGN.md section 6.3)

var codeKinds = map[string]error{
	"INVALID_REQUEST":           ErrInvalidRequest,
	"INVALID_URL":               ErrInvalidRequest,
	"URL_NOT_ALLOWED":           ErrInvalidRequest,
	"INVALID_CALLBACK_URL":      ErrInvalidRequest,
	"FILE_TOO_LARGE":            ErrInvalidRequest,
	"UNSUPPORTED_FORMAT":        ErrInvalidRequest,
	"IDEMPOTENCY_BODY_MISMATCH": ErrInvalidRequest,
	"UNAUTHORIZED":              ErrAuthentication,
	"INSUFFICIENT_CREDITS":      ErrInsufficientCredits,
	"INSUFFICIENT_SCOPE":        ErrPermissionDenied,
	"ACCOUNT_SUSPENDED":         ErrPermissionDenied,
	"NOT_FOUND":                 ErrNotFound,
	"RESULTS_UNAVAILABLE":       ErrResultsUnavailable,
	"JOB_NOT_CANCELLABLE":       ErrConflict,
	"IDEMPOTENCY_IN_PROGRESS":   ErrConflict,
	"RESULTS_NOT_READY":         ErrResultsNotReady,
	"RATE_LIMITED":              ErrRateLimit,
	"TOO_MANY_ACTIVE_JOBS":      ErrRateLimit,
	"THROTTLED":                 ErrRateLimit,
	"INTERNAL_ERROR":            ErrInternalServer,
	"SERVICE_UNAVAILABLE":       ErrInternalServer,
}

var statusKinds = map[int]error{
	400: ErrInvalidRequest,
	401: ErrAuthentication,
	402: ErrInsufficientCredits,
	403: ErrPermissionDenied,
	404: ErrNotFound,
	409: ErrConflict,
	413: ErrInvalidRequest,
	415: ErrInvalidRequest,
	422: ErrInvalidRequest,
	429: ErrRateLimit,
}

// errorKind: the code decides first; the status decides when the code is missing or unknown.
func errorKind(status int, code string) error {
	if k, ok := codeKinds[code]; ok {
		return k
	}
	if k, ok := statusKinds[status]; ok {
		return k
	}
	if status >= 500 {
		return ErrInternalServer
	}
	return ErrAPI
}

// parseRetryAfter reads delta-seconds (fractions allowed) or an HTTP date.
func parseRetryAfter(value string, now time.Time) (time.Duration, bool) {
	value = strings.TrimSpace(value)
	if value == "" {
		return 0, false
	}
	if seconds, err := strconv.ParseFloat(value, 64); err == nil {
		if math.IsNaN(seconds) || math.IsInf(seconds, 0) || seconds < 0 {
			return 0, false
		}
		return secondsToDuration(seconds), true
	}
	when, err := http.ParseTime(value)
	if err != nil {
		return 0, false
	}
	d := when.Sub(now)
	if d < 0 {
		d = 0
	}
	return d, true
}

func secondsToDuration(seconds float64) time.Duration {
	if seconds*float64(time.Second) >= float64(math.MaxInt64) {
		return time.Duration(math.MaxInt64)
	}
	return time.Duration(math.Round(seconds * float64(time.Second)))
}

// newAPIError builds the typed error for a non-2xx response.
func newAPIError(status int, header http.Header, body []byte, now time.Time) *APIError {
	e := &APIError{Status: status, Header: header}
	text := strings.TrimSpace(string(body))
	if text != "" {
		var decoded any
		if json.Unmarshal(body, &decoded) == nil {
			if m, ok := decoded.(map[string]any); ok {
				e.Body = m
			}
		}
	}
	if e.Body != nil {
		e.Message = bodyString(e.Body, "error")
		if e.Message == "" {
			e.Message = "HTTP " + strconv.Itoa(status)
		}
		e.Code = bodyString(e.Body, "code")
		e.DocURL = bodyString(e.Body, "docUrl")
		e.Param = bodyString(e.Body, "param")
		e.RequestID = bodyString(e.Body, "requestId")
	} else {
		snippet := text
		if r := []rune(snippet); len(r) > 200 {
			snippet = string(r[:200])
		}
		if snippet != "" {
			e.Message = "HTTP " + strconv.Itoa(status) + ": " + snippet
		} else {
			e.Message = "HTTP " + strconv.Itoa(status)
		}
	}
	if e.DocURL == "" && e.Code != "" {
		e.DocURL = errorDocsURL + e.Code
	}
	if e.RequestID == "" && header != nil {
		e.RequestID = header.Get("X-Request-Id")
	}
	if header != nil {
		e.RetryAfter, e.retryAfterSet = parseRetryAfter(header.Get("Retry-After"), now)
	}
	e.kind = errorKind(status, e.Code)
	if e.kind == ErrResultsUnavailable || e.kind == ErrResultsNotReady {
		e.State = bodyString(e.Body, "state")
		e.Stage = bodyString(e.Body, "stage")
		e.StageStatus = bodyString(e.Body, "stageStatus")
	}
	if e.kind == ErrResultsUnavailable {
		e.Reason = bodyString(e.Body, "reason")
		e.ErrorCode = bodyString(e.Body, "errorCode")
		if f, ok := e.Body["trackIndex"].(float64); ok && f == math.Trunc(f) {
			i := int(f)
			e.TrackIndex = &i
		}
	}
	return e
}

func bodyString(m map[string]any, key string) string {
	s, _ := m[key].(string)
	return s
}

func missingKeyError() *APIError {
	return &APIError{
		Message: "No API key provided. Pass framequery.WithAPIKey(...) or set the " +
			envAPIKey + " environment variable.",
		kind: ErrAuthentication,
	}
}
