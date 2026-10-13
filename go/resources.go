package framequery

import (
	"context"
	"net/http"
	"net/url"
	"strconv"
)

// BatchMode is how a batch's clips become jobs.
type BatchMode string

// Batch modes.
const (
	// BatchModeIndependent creates one job per clip (the default).
	BatchModeIndependent BatchMode = "independent"
	// BatchModeContinuous joins the clips into one job.
	BatchModeContinuous BatchMode = "continuous"
)

// BatchesService is c.Batches.
type BatchesService struct {
	client *Client
}

// BatchClip is one clip of [BatchesService.Create].
type BatchClip struct {
	SourceURL     string
	FileName      string
	DownloadToken string
	Provider      string
	// Metadata is per clip (independent mode), merged over the batch-level metadata.
	Metadata map[string]string
}

// CreateBatchParams are the options of [BatchesService.Create].
type CreateBatchParams struct {
	// Mode defaults to BatchModeIndependent.
	Mode           BatchMode
	ProcessingMode ProcessingMode
	CallbackURL    string
	Metadata       map[string]string
	IdempotencyKey string
}

// Create is POST /jobs/batch: up to 100 URL clips in one request.
func (s *BatchesService) Create(ctx context.Context, clips []BatchClip, params *CreateBatchParams) (*Batch, error) {
	if params == nil {
		params = &CreateBatchParams{}
	}
	wire := make([]map[string]any, 0, len(clips))
	for _, clip := range clips {
		m := map[string]any{}
		putString(m, "sourceUrl", clip.SourceURL)
		putString(m, "fileName", clip.FileName)
		putString(m, "downloadToken", clip.DownloadToken)
		putString(m, "provider", clip.Provider)
		putMetadata(m, clip.Metadata)
		wire = append(wire, m)
	}
	mode := params.Mode
	if mode == "" {
		mode = BatchModeIndependent
	}
	body := map[string]any{"clips": wire, "mode": string(mode)}
	putString(body, "processingMode", string(params.ProcessingMode))
	putString(body, "callbackUrl", params.CallbackURL)
	putMetadata(body, params.Metadata)
	resp, err := s.client.do(ctx, requestSpec{
		method: http.MethodPost, path: "/jobs/batch", body: body, auth: true,
		idempotencyKey: orKey(params.IdempotencyKey),
	})
	if err != nil {
		return nil, err
	}
	data, raw, requestID, err := envelope(resp)
	if err != nil {
		return nil, err
	}
	return parseBatch(data, raw, requestID), nil
}

// PricingService is c.Pricing. Its endpoints need no API key and never send one.
type PricingService struct {
	client *Client
}

// Get is GET /pricing: the live price table (US cents per footage-hour).
func (s *PricingService) Get(ctx context.Context) (*Pricing, error) {
	resp, err := s.client.do(ctx, requestSpec{method: http.MethodGet, path: "/pricing"})
	if err != nil {
		return nil, err
	}
	data, raw, requestID, err := envelope(resp)
	if err != nil {
		return nil, err
	}
	return parsePricing(data, raw, requestID), nil
}

// EstimateParams are the options of [PricingService.Estimate].
type EstimateParams struct {
	// DurationSeconds is the footage duration (billed per second, 30 s minimum). Required.
	DurationSeconds float64
	// ProcessingMode is sent as the "mode" query parameter (default all).
	ProcessingMode ProcessingMode
	// Tier is "standard" (default) or "raw".
	Tier string
	// AudioTracks is the number of transcribed audio tracks (default 1).
	AudioTracks int
	// PriorUsageSeconds is the billable seconds already used this UTC month (GET /quota
	// api.monthUsageSeconds), for volume pricing.
	PriorUsageSeconds int64
}

// Estimate is GET /pricing/estimate: the exact charge for one job, computed by the billing code.
func (s *PricingService) Estimate(ctx context.Context, params *EstimateParams) (*PriceEstimate, error) {
	if params == nil {
		params = &EstimateParams{}
	}
	q := url.Values{"durationSeconds": {formatFloat(params.DurationSeconds)}}
	if params.ProcessingMode != "" {
		q.Set("mode", string(params.ProcessingMode))
	}
	if params.Tier != "" {
		q.Set("tier", params.Tier)
	}
	if params.AudioTracks > 0 {
		q.Set("audioTracks", strconv.Itoa(params.AudioTracks))
	}
	if params.PriorUsageSeconds > 0 {
		q.Set("priorUsageSeconds", strconv.FormatInt(params.PriorUsageSeconds, 10))
	}
	resp, err := s.client.do(ctx, requestSpec{method: http.MethodGet, path: "/pricing/estimate", query: q})
	if err != nil {
		return nil, err
	}
	data, raw, requestID, err := envelope(resp)
	if err != nil {
		return nil, err
	}
	return parsePriceEstimate(data, raw, requestID), nil
}

// FormatsService is c.Formats. Its endpoint needs no API key and never sends one.
type FormatsService struct {
	client *Client
}

// List is GET /formats: accepted formats and size limits.
func (s *FormatsService) List(ctx context.Context) (*Formats, error) {
	resp, err := s.client.do(ctx, requestSpec{method: http.MethodGet, path: "/formats"})
	if err != nil {
		return nil, err
	}
	data, raw, requestID, err := envelope(resp)
	if err != nil {
		return nil, err
	}
	return parseFormats(data, raw, requestID), nil
}

// QuotaService is c.Quota.
type QuotaService struct {
	client *Client
}

// Get is GET /quota: credits and usage.
func (s *QuotaService) Get(ctx context.Context) (*Quota, error) {
	resp, err := s.client.do(ctx, requestSpec{method: http.MethodGet, path: "/quota", auth: true})
	if err != nil {
		return nil, err
	}
	data, raw, requestID, err := envelope(resp)
	if err != nil {
		return nil, err
	}
	return parseQuota(data, raw, requestID), nil
}
