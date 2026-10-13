// Package framequery is the Go SDK for the FrameQuery API: scene detection, frame captions and
// transcripts for any video or audio file.
//
//	c := framequery.NewClient() // reads FRAMEQUERY_API_KEY
//	res, err := c.Process(ctx, "interview.mp4", nil) // or an https:// URL
//	if err != nil {
//		log.Fatal(err)
//	}
//	if res.Transcript != nil {
//		fmt.Println(res.Transcript.Text)
//	}
//	for _, s := range res.Scenes {
//		fmt.Printf("%.1fs  %s\n", s.StartTime, s.Description)
//	}
//
// Resources hang off the client: [Client.Jobs], [Client.Batches], [Client.Pricing],
// [Client.Formats], [Client.Quota] and [Client.Webhooks]. Every method takes a
// [context.Context] first. Failed API calls return an [*APIError] (use [errors.As] for the
// details and [errors.Is] with the sentinels such as [ErrRateLimit] for the class).
//
// The behaviour shared by every FrameQuery SDK (retries, idempotency keys, polling, uploads,
// pagination, webhooks) is specified in DESIGN.md at the root of the SDK repository.
package framequery

import (
	"context"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"os"
	"runtime"
	"strings"
	"time"
)

// Version is the SDK version, sent in the User-Agent header.
const Version = "0.2.0"

// Defaults (DESIGN.md sections 2, 7 and 8).
const (
	DefaultBaseURL     = "https://api.framequery.com/v1/api"
	DefaultTimeout     = 60 * time.Second
	DefaultMaxRetries  = 3
	DefaultWaitTimeout = 2 * time.Hour
)

const (
	envAPIKey        = "FRAMEQUERY_API_KEY"
	envBaseURL       = "FRAMEQUERY_BASE_URL"
	envWebhookSecret = "FRAMEQUERY_WEBHOOK_SECRET"
	envLog           = "FRAMEQUERY_LOG"
)

var userAgent = "framequery-go/" + Version + " (go " + strings.TrimPrefix(runtime.Version(), "go") +
	"; " + runtime.GOOS + ")"

// Client is a FrameQuery API client. Create one with [NewClient] and reuse it; it is safe for
// concurrent use.
type Client struct {
	// Jobs creates, inspects, waits for, lists and cancels jobs, and reads their results.
	Jobs *JobsService
	// Batches creates up to 100 URL jobs in one request.
	Batches *BatchesService
	// Pricing reads the price table and exact estimates (no API key needed).
	Pricing *PricingService
	// Formats lists accepted formats and limits (no API key needed).
	Formats *FormatsService
	// Quota reads the credit balance.
	Quota *QuotaService
	// Webhooks verifies deliveries and reads the delivery log.
	Webhooks *WebhooksService

	apiKey        string
	baseURL       string
	webhookSecret string
	timeout       time.Duration
	maxRetries    int
	headers       http.Header
	http          *http.Client
	uploadHTTP    *http.Client
	logger        *slog.Logger

	// Test seams: the conformance suite swaps these for a fake clock.
	sleep  func(ctx context.Context, d time.Duration) error
	now    func() time.Time
	random func() float64
}

// Option configures a [Client].
type Option func(*Client)

// WithAPIKey sets the API key (default: the FRAMEQUERY_API_KEY environment variable). A client
// without a key can still call the keyless endpoints and verify webhooks; the first call that
// needs a key returns an [ErrAuthentication] error before any network I/O.
func WithAPIKey(key string) Option {
	return func(c *Client) {
		if key != "" {
			c.apiKey = key
		}
	}
}

// WithBaseURL overrides the API base URL (default: FRAMEQUERY_BASE_URL, else
// https://api.framequery.com/v1/api).
func WithBaseURL(baseURL string) Option {
	return func(c *Client) {
		if baseURL != "" {
			c.baseURL = strings.TrimRight(baseURL, "/")
		}
	}
}

// WithWebhookSecret sets the secret used by [WebhooksService.Verify] and
// [WebhooksService.Unwrap] (default: FRAMEQUERY_WEBHOOK_SECRET).
func WithWebhookSecret(secret string) Option {
	return func(c *Client) {
		if secret != "" {
			c.webhookSecret = secret
		}
	}
}

// WithTimeout sets the timeout of each API request attempt (default 60 s). Uploads to cloud
// storage use 10 minutes per request.
func WithTimeout(d time.Duration) Option {
	return func(c *Client) {
		if d > 0 {
			c.timeout = d
		}
	}
}

// WithMaxRetries sets how many times a failed API call is retried (default 3, so at most 4
// attempts; 0 disables retries). See DESIGN.md section 7 for what is retried.
func WithMaxRetries(n int) Option {
	return func(c *Client) {
		if n < 0 {
			n = 0
		}
		c.maxRetries = n
	}
}

// WithHeader adds a header to every API request. It is never sent to cloud storage.
func WithHeader(name, value string) Option {
	return func(c *Client) { c.headers.Set(name, value) }
}

// WithHTTPClient sets the HTTP client used for API requests and uploads (for proxies, custom
// transports or request hooks). Its Timeout, if any, applies to API requests on top of the SDK's
// own; uploads use only their 10-minute deadline, never its cookie jar, and never follow
// redirects.
func WithHTTPClient(hc *http.Client) Option {
	return func(c *Client) {
		if hc != nil {
			c.http = hc
		}
	}
}

// WithLogger sets a structured logger. Log lines carry method, path, status, attempt, retry
// delay and request id; never the API key, webhook secrets, bodies or signed-URL query strings.
// Without it, FRAMEQUERY_LOG=debug|info|warn logs to stderr; otherwise logging is off.
func WithLogger(l *slog.Logger) Option {
	return func(c *Client) { c.logger = l }
}

// NewClient returns a client configured from the options and the FRAMEQUERY_* environment
// variables (options win).
func NewClient(opts ...Option) *Client {
	c := &Client{
		apiKey:        os.Getenv(envAPIKey),
		baseURL:       DefaultBaseURL,
		webhookSecret: os.Getenv(envWebhookSecret),
		timeout:       DefaultTimeout,
		maxRetries:    DefaultMaxRetries,
		headers:       http.Header{},
		http:          &http.Client{},
		sleep:         sleepContext,
		now:           time.Now,
		random:        rand.Float64,
	}
	if env := os.Getenv(envBaseURL); env != "" {
		c.baseURL = strings.TrimRight(env, "/")
	}
	for _, opt := range opts {
		opt(c)
	}
	if c.logger == nil {
		c.logger = loggerFromEnv()
	}
	up := *c.http
	up.Jar = nil
	up.Timeout = 0 // each upload request has its own 10-minute deadline
	up.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	c.uploadHTTP = &up

	c.Jobs = &JobsService{client: c}
	c.Batches = &BatchesService{client: c}
	c.Pricing = &PricingService{client: c}
	c.Formats = &FormatsService{client: c}
	c.Quota = &QuotaService{client: c}
	c.Webhooks = &WebhooksService{client: c}
	return c
}

// BaseURL returns the API base URL the client sends requests to.
func (c *Client) BaseURL() string { return c.baseURL }

// MaxRetries returns the configured retry count.
func (c *Client) MaxRetries() int { return c.maxRetries }

func loggerFromEnv() *slog.Logger {
	var level slog.Level
	switch strings.ToLower(strings.TrimSpace(os.Getenv(envLog))) {
	case "debug":
		level = slog.LevelDebug
	case "info":
		level = slog.LevelInfo
	case "warn", "warning":
		level = slog.LevelWarn
	case "error":
		level = slog.LevelError
	default:
		return nil
	}
	h := slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: level})
	return slog.New(h).With("sdk", "framequery")
}

func sleepContext(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return ctx.Err()
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

// Ptr returns a pointer to v, for optional parameters such as [TranscriptParams.Track].
func Ptr[T any](v T) *T { return &v }
