package framequery

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

// DefaultWebhookTolerance is how far a webhook timestamp may be from now (either way).
const DefaultWebhookTolerance = 300 * time.Second

// webhookNow is the verification clock (the conformance suite fixes it).
var webhookNow = time.Now

// WebhookOption configures [VerifyWebhook] and [UnwrapWebhook].
type WebhookOption func(*webhookConfig)

type webhookConfig struct {
	tolerance time.Duration
}

// WithTolerance sets the accepted clock skew (default 300 s; exactly the tolerance is accepted).
func WithTolerance(d time.Duration) WebhookOption {
	return func(c *webhookConfig) { c.tolerance = d }
}

// headerValue reads a header case-insensitively (also from hand-built, non-canonical maps).
func headerValue(h http.Header, name string) (string, bool) {
	if v, ok := h[http.CanonicalHeaderKey(name)]; ok && len(v) > 0 {
		return v[0], true
	}
	for k, v := range h {
		if strings.EqualFold(k, name) && len(v) > 0 {
			return v[0], true
		}
	}
	return "", false
}

func webhookKey(secret string) ([]byte, error) {
	if secret == "" {
		secret = os.Getenv(envWebhookSecret)
	}
	if secret == "" {
		return nil, &WebhookVerificationError{
			Reason:  ReasonInvalidSecret,
			Message: "No webhook secret. Pass one or set the " + envWebhookSecret + " environment variable.",
		}
	}
	key, err := base64.StdEncoding.Strict().DecodeString(strings.TrimPrefix(secret, "whsec_"))
	if err != nil {
		return nil, &WebhookVerificationError{Reason: ReasonInvalidSecret, Message: "The webhook secret is not valid base64."}
	}
	if len(key) == 0 {
		return nil, &WebhookVerificationError{Reason: ReasonInvalidSecret, Message: "The webhook secret is empty."}
	}
	return key, nil
}

// VerifyWebhook verifies a Standard Webhooks delivery (DESIGN.md section 12) and returns a
// [*WebhookVerificationError] when it is not genuine. payload is the raw request body (verify
// the bytes you received: re-serialised JSON never matches); secret defaults to
// FRAMEQUERY_WEBHOOK_SECRET. No API key is needed.
func VerifyWebhook(payload []byte, headers http.Header, secret string, opts ...WebhookOption) error {
	cfg := webhookConfig{tolerance: DefaultWebhookTolerance}
	for _, opt := range opts {
		opt(&cfg)
	}
	msgID, hasID := headerValue(headers, "webhook-id")
	timestamp, hasTS := headerValue(headers, "webhook-timestamp")
	signature, hasSig := headerValue(headers, "webhook-signature")
	if !hasID || !hasTS || !hasSig {
		var missing []string
		for _, h := range []struct {
			name string
			ok   bool
		}{{"webhook-id", hasID}, {"webhook-timestamp", hasTS}, {"webhook-signature", hasSig}} {
			if !h.ok {
				missing = append(missing, h.name)
			}
		}
		return &WebhookVerificationError{
			Reason:  ReasonMissingHeader,
			Message: "Missing webhook header(s): " + strings.Join(missing, ", "),
		}
	}

	tsText := strings.TrimSpace(timestamp)
	ts, err := strconv.ParseInt(tsText, 10, 64)
	if tsText == "" || strings.Trim(tsText, "0123456789") != "" || err != nil {
		return &WebhookVerificationError{Reason: ReasonInvalidTimestamp, Message: "webhook-timestamp is not an integer Unix time."}
	}
	now := webhookNow().Unix()
	tolerance := int64(cfg.tolerance / time.Second)
	if now-ts > tolerance {
		return &WebhookVerificationError{Reason: ReasonTimestampTooOld, Message: "The webhook timestamp is too old (possible replay)."}
	}
	if ts-now > tolerance {
		return &WebhookVerificationError{Reason: ReasonTimestampTooNew, Message: "The webhook timestamp is in the future."}
	}

	key, err := webhookKey(secret)
	if err != nil {
		return err
	}
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(msgID + "." + tsText + "."))
	mac.Write(payload)
	expected := []byte(base64.StdEncoding.EncodeToString(mac.Sum(nil)))

	matched := false
	for _, entry := range strings.Split(signature, " ") {
		version, value, ok := strings.Cut(entry, ",")
		if !ok || version != "v1" {
			continue
		}
		if subtle.ConstantTimeCompare(expected, []byte(value)) == 1 {
			matched = true
		}
	}
	if !matched {
		return &WebhookVerificationError{Reason: ReasonInvalidSignature, Message: "No webhook signature matches the payload."}
	}
	return nil
}

// UnwrapWebhook verifies a delivery, then parses it into a [WebhookEvent] whose ID is the
// webhook-id header (stable across retries of one event: dedupe on it).
func UnwrapWebhook(payload []byte, headers http.Header, secret string, opts ...WebhookOption) (*WebhookEvent, error) {
	if err := VerifyWebhook(payload, headers, secret, opts...); err != nil {
		return nil, err
	}
	body := decodeObject(payload)
	if body == nil {
		return nil, &WebhookVerificationError{Reason: ReasonInvalidPayload, Message: "The webhook body is not a JSON object."}
	}
	id, _ := headerValue(headers, "webhook-id")
	return parseWebhookEvent(body, cloneRaw(payload), id), nil
}

// WebhooksService is c.Webhooks: verify deliveries with the client's webhook secret and read the
// delivery log.
type WebhooksService struct {
	client *Client
}

func (s *WebhooksService) secret(secret []string) string {
	if len(secret) > 0 && secret[0] != "" {
		return secret[0]
	}
	return s.client.webhookSecret
}

// Verify is [VerifyWebhook] with the client's webhook secret (or the one given).
func (s *WebhooksService) Verify(payload []byte, headers http.Header, secret ...string) error {
	return VerifyWebhook(payload, headers, s.secret(secret))
}

// Unwrap is [UnwrapWebhook] with the client's webhook secret (or the one given).
func (s *WebhooksService) Unwrap(payload []byte, headers http.Header, secret ...string) (*WebhookEvent, error) {
	return UnwrapWebhook(payload, headers, s.secret(secret))
}

// ListDeliveriesParams are the options of [WebhooksService.ListDeliveries].
type ListDeliveriesParams struct {
	// JobID restricts the log to one job.
	JobID string
}

// ListDeliveries is GET /webhooks/deliveries: the last 100 deliveries, newest first.
func (s *WebhooksService) ListDeliveries(ctx context.Context, params *ListDeliveriesParams) ([]WebhookDelivery, error) {
	q := url.Values{}
	if params != nil && params.JobID != "" {
		q.Set("jobId", params.JobID)
	}
	resp, err := s.client.do(ctx, requestSpec{method: http.MethodGet, path: "/webhooks/deliveries", query: q, auth: true})
	if err != nil {
		return nil, err
	}
	items, _, err := envelopeList(resp)
	if err != nil {
		return nil, err
	}
	out := make([]WebhookDelivery, 0, len(items))
	for _, item := range items {
		out = append(out, parseWebhookDelivery(decodeObject(item), item))
	}
	return out, nil
}

// SendTest is POST /webhooks/test: sends a signed webhook.test event to url and reports the
// attempt.
func (s *WebhooksService) SendTest(ctx context.Context, target string) (*WebhookTestResult, error) {
	resp, err := s.client.do(ctx, requestSpec{
		method: http.MethodPost, path: "/webhooks/test", body: map[string]any{"url": target}, auth: true,
	})
	if err != nil {
		return nil, err
	}
	data, raw, requestID, err := envelope(resp)
	if err != nil {
		return nil, err
	}
	return parseWebhookTestResult(data, raw, requestID), nil
}
