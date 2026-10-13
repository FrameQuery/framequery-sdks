package framequery

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Retry policy (DESIGN.md section 7).
const (
	initialBackoff = 0.5 // seconds
	maxBackoff     = 8.0 // seconds
	backoffJitter  = 0.25
	maxRetryAfter  = 60 * time.Second
)

// requestSpec is one API call.
type requestSpec struct {
	method         string
	path           string
	query          url.Values
	body           map[string]any
	auth           bool
	idempotencyKey string
}

// retrySafe: GET, or a POST that carries an idempotency key (DESIGN.md 7.1).
func (s requestSpec) retrySafe() bool {
	return s.method == http.MethodGet || s.idempotencyKey != ""
}

type apiResponse struct {
	status int
	header http.Header
	body   []byte
}

// do runs spec with retries and returns the successful response, an *APIError, or the
// context's error when ctx ends.
func (c *Client) do(ctx context.Context, spec requestSpec) (*apiResponse, error) {
	if spec.auth && c.apiKey == "" {
		return nil, missingKeyError()
	}
	var payload []byte
	if spec.body != nil {
		body := make(map[string]any, len(spec.body)+1)
		for k, v := range spec.body {
			body[k] = v
		}
		if spec.idempotencyKey != "" {
			body["idempotencyKey"] = spec.idempotencyKey
		}
		var err error
		if payload, err = json.Marshal(body); err != nil {
			return nil, fmt.Errorf("framequery: encode request body: %w", err)
		}
	}
	target := c.baseURL + spec.path
	if len(spec.query) > 0 {
		target += "?" + spec.query.Encode()
	}
	for attempt := 1; ; attempt++ {
		resp, apiErr, err := c.attempt(ctx, spec, target, payload, attempt)
		if err != nil {
			return nil, err
		}
		if apiErr == nil {
			return resp, nil
		}
		delay, ok := c.retryDelay(spec, apiErr, attempt)
		if !ok {
			return nil, apiErr
		}
		if c.logger != nil {
			c.logger.Info("framequery: retrying", "method", spec.method, "path", spec.path,
				"status", apiErr.Status, "code", apiErr.Code, "delay", delay, "attempt", attempt+1)
		}
		if err := c.sleep(ctx, delay); err != nil {
			return nil, fmt.Errorf("framequery: %s %s: %w", spec.method, spec.path, err)
		}
	}
}

func (c *Client) attempt(ctx context.Context, spec requestSpec, target string, payload []byte, attempt int) (*apiResponse, *APIError, error) {
	actx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	var body io.Reader
	if payload != nil {
		body = bytes.NewReader(payload)
	}
	req, err := http.NewRequestWithContext(actx, spec.method, target, body)
	if err != nil {
		return nil, nil, fmt.Errorf("framequery: build request: %w", err)
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", userAgent)
	for name, values := range c.headers {
		req.Header[name] = append([]string(nil), values...)
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if spec.auth {
		req.Header.Set("Authorization", "Bearer "+c.apiKey)
	} else {
		// Keyless discovery: never send a key, even one set through WithHeader.
		req.Header.Del("Authorization")
		req.Header.Del("X-Api-Key")
	}
	if spec.idempotencyKey != "" {
		req.Header.Set("Idempotency-Key", spec.idempotencyKey)
	}

	resp, err := c.http.Do(req)
	var data []byte
	if err == nil {
		data, err = io.ReadAll(resp.Body)
		resp.Body.Close()
	}
	if err != nil {
		if ctx.Err() != nil {
			return nil, nil, fmt.Errorf("framequery: %s %s: %w", spec.method, spec.path, ctx.Err())
		}
		c.logRequest(spec, attempt, 0, "")
		return nil, connectionError(err), nil
	}
	c.logRequest(spec, attempt, resp.StatusCode, resp.Header.Get("X-Request-Id"))
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return &apiResponse{status: resp.StatusCode, header: resp.Header, body: data}, nil, nil
	}
	return nil, newAPIError(resp.StatusCode, resp.Header, data, c.now()), nil
}

func (c *Client) logRequest(spec requestSpec, attempt, status int, requestID string) {
	if c.logger == nil {
		return
	}
	c.logger.Debug("framequery: request", "method", spec.method, "path", spec.path,
		"status", status, "attempt", attempt, "requestId", requestID)
}

func connectionError(err error) *APIError {
	if isTimeout(err) {
		return &APIError{Message: "Request timed out.", kind: ErrTimeout, cause: err}
	}
	return &APIError{Message: "Connection error: " + err.Error(), kind: ErrConnection, cause: err}
}

func isTimeout(err error) bool {
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}

// retryDelay returns how long to wait before retrying after e on attempt (1-based), or false to
// return e now.
func (c *Client) retryDelay(spec requestSpec, e *APIError, attempt int) (time.Duration, bool) {
	if attempt > c.maxRetries {
		return 0, false
	}
	var retryable bool
	switch {
	case e.kind == ErrConnection || e.kind == ErrTimeout:
		retryable = spec.retrySafe()
	case e.Status == 429 || e.Status == 503:
		retryable = true
	case e.Status == 409 && e.Code == "IDEMPOTENCY_IN_PROGRESS":
		retryable = spec.idempotencyKey != ""
	case e.Status == 408 || e.Status == 500 || e.Status == 502 || e.Status == 504:
		retryable = spec.retrySafe()
	}
	if !retryable {
		return 0, false
	}
	if e.retryAfterSet {
		if e.RetryAfter > maxRetryAfter {
			return 0, false
		}
		return e.RetryAfter, true
	}
	return c.backoff(attempt), true
}

// backoff is the jittered exponential delay before retry n (1-based):
// min(8, 0.5 * 2^(n-1)) * (1 - 0.25 * r).
func (c *Client) backoff(n int) time.Duration {
	base := math.Min(maxBackoff, initialBackoff*math.Pow(2, float64(n-1)))
	return secondsToDuration(base * (1 - backoffJitter*c.random()))
}

// envelope decodes {"data": {...}, "requestId": "..."}.
func envelope(resp *apiResponse) (object, json.RawMessage, string, error) {
	top := decodeObject(resp.body)
	if top == nil {
		snippet := strings.TrimSpace(string(resp.body))
		if r := []rune(snippet); len(r) > 200 {
			snippet = string(r[:200])
		}
		return nil, nil, "", &APIError{
			Status:  resp.status,
			Message: "Expected a JSON object response, got: " + strconv.Quote(snippet),
			Header:  resp.header,
			kind:    ErrAPI,
		}
	}
	requestID := top.str("requestId")
	if requestID == "" {
		requestID = resp.header.Get("X-Request-Id")
	}
	data, raw := top.obj("data")
	if data == nil {
		data, raw = object{}, json.RawMessage("{}")
	}
	return data, raw, requestID, nil
}

// envelopeList decodes {"data": [...], ...}; it returns the item objects and the top object.
func envelopeList(resp *apiResponse) ([]json.RawMessage, object, error) {
	top := decodeObject(resp.body)
	if top == nil {
		return nil, nil, &APIError{
			Status:  resp.status,
			Message: "Expected a JSON object response.",
			Header:  resp.header,
			kind:    ErrAPI,
		}
	}
	return top.objList("data"), top, nil
}

func newIdempotencyKey() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic("framequery: crypto/rand failed: " + err.Error())
	}
	b[6] = (b[6] & 0x0f) | 0x40 // version 4
	b[8] = (b[8] & 0x3f) | 0x80 // RFC 4122 variant
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

func pathSegment(s string) string { return url.PathEscape(s) }

func formatFloat(v float64) string { return strconv.FormatFloat(v, 'f', -1, 64) }
