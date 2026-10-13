package framequery

import (
	"encoding/json"
	"errors"
	"strconv"
	"strings"
)

// JobState is the derived job state. Branch on it, not on the legacy Job.Status. Unknown future
// values are kept verbatim.
type JobState string

// Known job states (DESIGN.md section 5.1).
const (
	StateQueued         JobState = "queued"
	StateAwaitingUpload JobState = "awaiting_upload"
	StateProcessing     JobState = "processing"
	StateCompleted      JobState = "completed"
	StateFailed         JobState = "failed"
	StateCancelled      JobState = "cancelled"
	StateExpired        JobState = "expired"
)

// IsTerminal reports whether s is completed, failed, cancelled or expired.
func (s JobState) IsTerminal() bool {
	switch s {
	case StateCompleted, StateFailed, StateCancelled, StateExpired:
		return true
	}
	return false
}

// IsKnown reports whether s is one of the states this SDK version knows.
func (s JobState) IsKnown() bool {
	switch s {
	case StateQueued, StateAwaitingUpload, StateProcessing:
		return true
	}
	return s.IsTerminal()
}

// ProcessingMode selects the stages a job runs.
type ProcessingMode string

// Processing modes.
const (
	ProcessingModeAll        ProcessingMode = "all"
	ProcessingModeTranscript ProcessingMode = "transcript"
	ProcessingModeVision     ProcessingMode = "vision"
)

// Webhook event types ([WebhookEvent.Type]); unknown types are kept as strings.
const (
	EventJobCompleted = "job.completed"
	EventJobFailed    = "job.failed"
	EventJobCancelled = "job.cancelled"
	EventWebhookTest  = "webhook.test"
)

// ---------------------------------------------------------------------------------------------
// Jobs

// JobError is a job or stage failure (data on the Job, not a Go error).
type JobError struct {
	rawJSON
	Code    string `json:"code"`
	Message string `json:"message"`
	Stage   string `json:"stage,omitempty"`
}

func parseJobError(o object, raw json.RawMessage) *JobError {
	return &JobError{
		rawJSON: rawJSON{raw},
		Code:    o.str("code"),
		Message: o.str("message"),
		Stage:   o.str("stage"),
	}
}

// Stage is one pipeline stage. Status is pending, running, completed, failed or skipped, or ""
// when the server did not report the stage.
type Stage struct {
	rawJSON
	Status      string    `json:"status"`
	StartedAt   string    `json:"startedAt,omitempty"`
	CompletedAt string    `json:"completedAt,omitempty"`
	Error       *JobError `json:"error,omitempty"`
}

func parseStage(o object, raw json.RawMessage) Stage {
	s := Stage{
		rawJSON:     rawJSON{raw},
		Status:      o.str("status"),
		StartedAt:   o.str("startedAt"),
		CompletedAt: o.str("completedAt"),
	}
	if e, eraw := o.obj("error"); e != nil {
		s.Error = parseJobError(e, eraw)
	}
	return s
}

// Stages holds per-stage status. A missing stage has Status "", so
// job.Stages.Vision.Status is always safe to read.
type Stages struct {
	rawJSON
	Ingest     Stage `json:"ingest"`
	Vision     Stage `json:"vision"`
	Transcript Stage `json:"transcript"`
}

func parseStages(o object, raw json.RawMessage) Stages {
	return Stages{
		rawJSON:    rawJSON{raw},
		Ingest:     parseStage(o.objOrEmpty("ingest")),
		Vision:     parseStage(o.objOrEmpty("vision")),
		Transcript: parseStage(o.objOrEmpty("transcript")),
	}
}

// JobFormat is the detected format. Tier is "standard" or "raw" (camera RAW pricing).
type JobFormat struct {
	rawJSON
	Tier      string `json:"tier"`
	Container string `json:"container,omitempty"`
	Extension string `json:"extension,omitempty"`
}

func parseJobFormat(o object, raw json.RawMessage) JobFormat {
	return JobFormat{
		rawJSON:   rawJSON{raw},
		Tier:      o.str("tier"),
		Container: o.str("container"),
		Extension: o.str("extension"),
	}
}

// Billing amounts are US cents. Only completed stages are charged.
type Billing struct {
	rawJSON
	Tier            string `json:"tier"`
	Currency        string `json:"currency"`
	BillableSeconds *int   `json:"billableSeconds,omitempty"`
	EstimatedCents  *int   `json:"estimatedCents,omitempty"`
	ChargedCents    *int   `json:"chargedCents,omitempty"`
}

func parseBilling(o object, raw json.RawMessage) *Billing {
	return &Billing{
		rawJSON:         rawJSON{raw},
		Tier:            o.str("tier"),
		Currency:        o.str("currency"),
		BillableSeconds: o.optInt("billableSeconds"),
		EstimatedCents:  o.optInt("estimatedCents"),
		ChargedCents:    o.optInt("chargedCents"),
	}
}

// AudioTrackUploadURL is the signed upload URL of one extra audio track.
type AudioTrackUploadURL struct {
	Index     int    `json:"index"`
	UploadURL string `json:"uploadUrl"`
}

// UploadTarget holds the signed Google Cloud Storage targets returned by POST /jobs (valid for
// one hour). Every header in Headers is part of the signature and must be sent verbatim.
type UploadTarget struct {
	URL                  string                `json:"uploadUrl"`
	Method               string                `json:"uploadMethod"`
	Headers              map[string]string     `json:"uploadHeaders"`
	ResumableURL         string                `json:"resumableUploadUrl,omitempty"`
	ExpiresInSeconds     int                   `json:"expiresInSeconds"`
	MaxUploadBytes       int64                 `json:"maxUploadBytes"`
	AudioUploadURL       string                `json:"audioUploadUrl,omitempty"`
	AudioTrackUploadURLs []AudioTrackUploadURL `json:"audioTrackUploadUrls,omitempty"`
	AudioUploadHeaders   map[string]string     `json:"audioUploadHeaders,omitempty"`
}

func parseUploadTarget(o object) *UploadTarget {
	t := &UploadTarget{
		URL:                  o.str("uploadUrl"),
		Method:               o.strOr("uploadMethod", "PUT"),
		Headers:              o.strMap("uploadHeaders"),
		ResumableURL:         o.str("resumableUploadUrl"),
		ExpiresInSeconds:     o.int("expiresInSeconds"),
		MaxUploadBytes:       o.int64("maxUploadBytes"),
		AudioUploadURL:       o.str("audioUploadUrl"),
		AudioTrackUploadURLs: []AudioTrackUploadURL{},
		AudioUploadHeaders:   o.strMap("audioUploadHeaders"),
	}
	for _, item := range o.objList("audioTrackUploadUrls") {
		u := decodeObject(item)
		t.AudioTrackUploadURLs = append(t.AudioTrackUploadURLs,
			AudioTrackUploadURL{Index: u.int("index"), UploadURL: u.str("uploadUrl")})
	}
	return t
}

// Job is a processing job. Branch on State; Status is the legacy pipeline string.
type Job struct {
	rawJSON
	JobID          string            `json:"jobId"`
	State          JobState          `json:"state"`
	Status         string            `json:"status"`
	ProcessingMode ProcessingMode    `json:"processingMode"`
	Format         JobFormat         `json:"format"`
	Stages         Stages            `json:"stages"`
	Error          *JobError         `json:"error,omitempty"`
	Metadata       map[string]string `json:"metadata"`
	// Links holds self, transcript, scenes and cancel, each only when applicable.
	Links            map[string]string `json:"links"`
	OriginalFilename string            `json:"originalFilename,omitempty"`
	Source           string            `json:"source,omitempty"`
	DurationSeconds  *float64          `json:"durationSeconds,omitempty"`
	BatchID          string            `json:"batchId,omitempty"`
	// CreatedAt, UpdatedAt and CompletedAt are RFC 3339 timestamps ("" when absent).
	CreatedAt                      string   `json:"createdAt,omitempty"`
	UpdatedAt                      string   `json:"updatedAt,omitempty"`
	CompletedAt                    string   `json:"completedAt,omitempty"`
	Billing                        *Billing `json:"billing,omitempty"`
	EstimatedCompletionTimeSeconds *int     `json:"estimatedCompletionTimeSeconds,omitempty"`
	AudioTrackCount                *int     `json:"audioTrackCount,omitempty"`
	AudioTracksCompleted           *int     `json:"audioTracksCompleted,omitempty"`
	AudioTrackNames                []string `json:"audioTrackNames"`
	ClipCount                      *int     `json:"clipCount,omitempty"`
	ContinuousShoot                *bool    `json:"continuousShoot,omitempty"`
	// Upload is set on create responses only.
	Upload *UploadTarget `json:"-"`
	// RequestID identifies the response that carried this Job ("" for list items and webhooks).
	RequestID string `json:"-"`
}

// IsTerminal reports whether the job is completed, failed, cancelled or expired.
func (j Job) IsTerminal() bool { return j.State.IsTerminal() }

// IsComplete reports whether the job is completed.
func (j Job) IsComplete() bool { return j.State == StateCompleted }

func normaliseState(s string) JobState {
	if s == "uploading" {
		return StateAwaitingUpload
	}
	return JobState(s)
}

func parseJob(o object, raw json.RawMessage, requestID string) Job {
	j := Job{
		rawJSON:                        rawJSON{raw},
		JobID:                          o.str("jobId"),
		State:                          normaliseState(o.str("state")),
		Status:                         o.str("status"),
		ProcessingMode:                 ProcessingMode(o.str("processingMode")),
		Format:                         parseJobFormat(o.objOrEmpty("format")),
		Stages:                         parseStages(o.objOrEmpty("stages")),
		Metadata:                       o.strMap("metadata"),
		Links:                          o.strMap("links"),
		OriginalFilename:               o.str("originalFilename"),
		Source:                         o.str("source"),
		DurationSeconds:                o.optFloat("durationSeconds"),
		BatchID:                        o.str("batchId"),
		CreatedAt:                      o.str("createdAt"),
		UpdatedAt:                      o.str("updatedAt"),
		CompletedAt:                    o.str("completedAt"),
		EstimatedCompletionTimeSeconds: o.optInt("estimatedCompletionTimeSeconds"),
		AudioTrackCount:                o.optInt("audioTrackCount"),
		AudioTracksCompleted:           o.optInt("audioTracksCompleted"),
		AudioTrackNames:                o.strList("audioTrackNames"),
		ClipCount:                      o.optInt("clipCount"),
		ContinuousShoot:                o.optBool("continuousShoot"),
		RequestID:                      requestID,
	}
	if e, eraw := o.obj("error"); e != nil {
		j.Error = parseJobError(e, eraw)
	}
	if b, braw := o.obj("billing"); b != nil {
		j.Billing = parseBilling(b, braw)
	}
	if _, ok := o.optStr("uploadUrl"); ok {
		j.Upload = parseUploadTarget(o)
	}
	return j
}

// UnmarshalJSON parses a Job from its wire JSON (for example a webhook's data object).
func (j *Job) UnmarshalJSON(b []byte) error {
	o := decodeObject(b)
	if o == nil {
		return errNotObject("Job")
	}
	*j = parseJob(o, cloneRaw(b), "")
	return nil
}

// BatchJob is one item of a batch: the Job plus the clip Index. A clip whose job could not be
// created has JobID "", State "failed" and Error.Code "INTERNAL_ERROR".
type BatchJob struct {
	Job
	Index int `json:"index"`
}

// Batch is the result of POST /jobs/batch.
type Batch struct {
	rawJSON
	BatchID   string     `json:"batchId"`
	Mode      BatchMode  `json:"mode"`
	Jobs      []BatchJob `json:"jobs"`
	RequestID string     `json:"-"`
}

func parseBatch(o object, raw json.RawMessage, requestID string) *Batch {
	b := &Batch{
		rawJSON:   rawJSON{raw},
		BatchID:   o.str("batchId"),
		Mode:      BatchMode(o.str("mode")),
		Jobs:      []BatchJob{},
		RequestID: requestID,
	}
	for _, item := range o.objList("jobs") {
		b.Jobs = append(b.Jobs, parseBatchJob(decodeObject(item), item))
	}
	return b
}

func parseBatchJob(o object, raw json.RawMessage) BatchJob {
	return BatchJob{Job: parseJob(o, raw, ""), Index: o.int("index")}
}

// UnmarshalJSON parses a BatchJob from its wire JSON.
func (b *BatchJob) UnmarshalJSON(data []byte) error {
	o := decodeObject(data)
	if o == nil {
		return errNotObject("BatchJob")
	}
	*b = parseBatchJob(o, cloneRaw(data))
	return nil
}

// ---------------------------------------------------------------------------------------------
// Results

// Scene is a detected scene. Times are seconds.
type Scene struct {
	rawJSON
	Index        int      `json:"index"`
	StartTime    float64  `json:"startTime"`
	EndTime      float64  `json:"endTime"`
	Description  string   `json:"description,omitempty"`
	Objects      []string `json:"objects"`
	ColorPalette []string `json:"colorPalette"`
	ShotType     string   `json:"shotType,omitempty"`
	ShotAngle    string   `json:"shotAngle,omitempty"`
}

func parseScene(o object, raw json.RawMessage) Scene {
	s := Scene{
		rawJSON:      rawJSON{raw},
		Index:        o.int("index"),
		Description:  o.str("description"),
		Objects:      o.strList("objects"),
		ColorPalette: o.strList("colorPalette"),
		ShotType:     o.str("shotType"),
		ShotAngle:    o.str("shotAngle"),
	}
	// startTime/endTime, falling back to the deprecated startTs/endTs.
	if v := o.optFloat("startTime"); v != nil {
		s.StartTime = *v
	} else {
		s.StartTime = o.float("startTs")
	}
	if v := o.optFloat("endTime"); v != nil {
		s.EndTime = *v
	} else {
		s.EndTime = o.float("endTs")
	}
	return s
}

// UnmarshalJSON parses a Scene from its wire JSON.
func (s *Scene) UnmarshalJSON(b []byte) error {
	o := decodeObject(b)
	if o == nil {
		return errNotObject("Scene")
	}
	*s = parseScene(o, cloneRaw(b))
	return nil
}

// TranscriptSegment is one transcript segment. Times are seconds. Speaker is an entry of the
// transcript's Speakers, or "" when diarization did not attribute the segment.
type TranscriptSegment struct {
	rawJSON
	StartTime float64 `json:"startTime"`
	EndTime   float64 `json:"endTime"`
	Text      string  `json:"text"`
	Speaker   string  `json:"speaker,omitempty"`
}

func parseSegment(o object, raw json.RawMessage) TranscriptSegment {
	s := TranscriptSegment{
		rawJSON:   rawJSON{raw},
		StartTime: o.float("startTime"),
		EndTime:   o.float("endTime"),
		Text:      o.str("text"),
	}
	if o.has("speaker") {
		s.Speaker = o.str("speaker")
	} else if tag := o.optInt("speakerTag"); tag != nil {
		s.Speaker = "Speaker " + strconv.Itoa(*tag)
	}
	return s
}

func segmentsAndText(o object) ([]TranscriptSegment, string) {
	segments := []TranscriptSegment{}
	for _, item := range o.objList("segments") {
		segments = append(segments, parseSegment(decodeObject(item), item))
	}
	text, ok := o.optStr("text")
	if !ok {
		parts := make([]string, len(segments))
		for i, s := range segments {
			parts[i] = s.Text
		}
		text = strings.Join(parts, " ")
	}
	return segments, text
}

// TranscriptTrack is one audio track of a multi-track job.
type TranscriptTrack struct {
	rawJSON
	TrackIndex int                 `json:"trackIndex"`
	TrackName  string              `json:"trackName,omitempty"`
	Status     string              `json:"status,omitempty"`
	Language   string              `json:"language,omitempty"`
	Speakers   []string            `json:"speakers"`
	Text       string              `json:"text"`
	Segments   []TranscriptSegment `json:"segments"`
	ErrorCode  string              `json:"errorCode,omitempty"`
}

func parseTrack(o object, raw json.RawMessage) TranscriptTrack {
	segments, text := segmentsAndText(o)
	return TranscriptTrack{
		rawJSON:    rawJSON{raw},
		TrackIndex: o.int("trackIndex"),
		TrackName:  o.str("trackName"),
		Status:     o.str("status"),
		Language:   o.str("language"),
		Speakers:   o.strList("speakers"),
		Text:       text,
		Segments:   segments,
		ErrorCode:  o.str("errorCode"),
	}
}

// Transcript is GET /jobs/{id}/transcript. Multi-track jobs without a track fill Tracks.
type Transcript struct {
	rawJSON
	JobID      string              `json:"jobId"`
	Language   string              `json:"language"`
	Speakers   []string            `json:"speakers"`
	Text       string              `json:"text"`
	Segments   []TranscriptSegment `json:"segments"`
	Tracks     []TranscriptTrack   `json:"tracks"`
	TrackIndex *int                `json:"trackIndex,omitempty"`
	TrackName  string              `json:"trackName,omitempty"`
	RequestID  string              `json:"-"`
}

func parseTranscript(o object, raw json.RawMessage, requestID string) *Transcript {
	segments, text := segmentsAndText(o)
	t := &Transcript{
		rawJSON:    rawJSON{raw},
		JobID:      o.str("jobId"),
		Language:   o.str("language"),
		Speakers:   o.strList("speakers"),
		Text:       text,
		Segments:   segments,
		Tracks:     []TranscriptTrack{},
		TrackIndex: o.optInt("trackIndex"),
		TrackName:  o.str("trackName"),
		RequestID:  requestID,
	}
	for _, item := range o.objList("tracks") {
		t.Tracks = append(t.Tracks, parseTrack(decodeObject(item), item))
	}
	return t
}

// UnmarshalJSON parses a Transcript from its wire JSON.
func (t *Transcript) UnmarshalJSON(b []byte) error {
	o := decodeObject(b)
	if o == nil {
		return errNotObject("Transcript")
	}
	*t = *parseTranscript(o, cloneRaw(b), "")
	return nil
}

// ProcessResult is what [Client.Process] returns. A stage that did not run gives a nil
// Transcript / nil Scenes (an empty, non-nil Scenes means the video has no cuts).
type ProcessResult struct {
	Job        *Job
	Transcript *Transcript
	Scenes     []Scene
}

// ---------------------------------------------------------------------------------------------
// Account and discovery

// APIQuota is the API credit position. Available is false when credits could not be read.
type APIQuota struct {
	rawJSON
	Available              bool   `json:"available"`
	BalanceCents           *int   `json:"balanceCents,omitempty"`
	HeldCents              *int   `json:"heldCents,omitempty"`
	AvailableCents         *int   `json:"availableCents,omitempty"`
	PayAsYouGo             *bool  `json:"payAsYouGo,omitempty"`
	MonthUsageSeconds      *int   `json:"monthUsageSeconds,omitempty"`
	Tier                   string `json:"tier,omitempty"`
	VolumeThresholdSeconds *int   `json:"volumeThresholdSeconds,omitempty"`
}

// Quota is GET /quota. Legacy desktop fields are readable through RawJSON.
type Quota struct {
	rawJSON
	API       APIQuota `json:"api"`
	RequestID string   `json:"-"`
}

func parseQuota(o object, raw json.RawMessage, requestID string) *Quota {
	a, araw := o.objOrEmpty("api")
	return &Quota{
		rawJSON: rawJSON{raw},
		API: APIQuota{
			rawJSON:                rawJSON{araw},
			Available:              a.bool("available"),
			BalanceCents:           a.optInt("balanceCents"),
			HeldCents:              a.optInt("heldCents"),
			AvailableCents:         a.optInt("availableCents"),
			PayAsYouGo:             a.optBool("payAsYouGo"),
			MonthUsageSeconds:      a.optInt("monthUsageSeconds"),
			Tier:                   a.str("tier"),
			VolumeThresholdSeconds: a.optInt("volumeThresholdSeconds"),
		},
		RequestID: requestID,
	}
}

// PricingTier is US cents per footage-hour, per stage.
type PricingTier struct {
	rawJSON
	VisionCentsPerHour           int `json:"visionCentsPerHour"`
	TranscriptCentsPerHour       int `json:"transcriptCentsPerHour"`
	VolumeVisionCentsPerHour     int `json:"volumeVisionCentsPerHour"`
	VolumeTranscriptCentsPerHour int `json:"volumeTranscriptCentsPerHour"`
	AllCentsPerHour              int `json:"allCentsPerHour"`
	VolumeAllCentsPerHour        int `json:"volumeAllCentsPerHour"`
}

func parsePricingTier(o object, raw json.RawMessage) PricingTier {
	return PricingTier{
		rawJSON:                      rawJSON{raw},
		VisionCentsPerHour:           o.int("visionCentsPerHour"),
		TranscriptCentsPerHour:       o.int("transcriptCentsPerHour"),
		VolumeVisionCentsPerHour:     o.int("volumeVisionCentsPerHour"),
		VolumeTranscriptCentsPerHour: o.int("volumeTranscriptCentsPerHour"),
		AllCentsPerHour:              o.int("allCentsPerHour"),
		VolumeAllCentsPerHour:        o.int("volumeAllCentsPerHour"),
	}
}

// Pricing is GET /pricing. Raw is the camera-RAW price tier (not the raw JSON: see RawJSON).
type Pricing struct {
	rawJSON
	Currency               string      `json:"currency"`
	Unit                   string      `json:"unit"`
	Standard               PricingTier `json:"standard"`
	Raw                    PricingTier `json:"raw"`
	VolumeThresholdSeconds int         `json:"volumeThresholdSeconds"`
	MinBillableSeconds     int         `json:"minBillableSeconds"`
	Rounding               string      `json:"rounding,omitempty"`
	RequestID              string      `json:"-"`
}

func parsePricing(o object, raw json.RawMessage, requestID string) *Pricing {
	return &Pricing{
		rawJSON:                rawJSON{raw},
		Currency:               o.str("currency"),
		Unit:                   o.str("unit"),
		Standard:               parsePricingTier(o.objOrEmpty("standard")),
		Raw:                    parsePricingTier(o.objOrEmpty("raw")),
		VolumeThresholdSeconds: o.int("volumeThresholdSeconds"),
		MinBillableSeconds:     o.int("minBillableSeconds"),
		Rounding:               o.str("rounding"),
		RequestID:              requestID,
	}
}

// PriceEstimate is GET /pricing/estimate: the exact charge if every requested stage completes.
type PriceEstimate struct {
	rawJSON
	Cents             int      `json:"cents"`
	USD               float64  `json:"usd"`
	Currency          string   `json:"currency"`
	BillableSeconds   int      `json:"billableSeconds"`
	DurationSeconds   *float64 `json:"durationSeconds,omitempty"`
	Tier              string   `json:"tier"`
	Mode              string   `json:"mode"`
	AudioTracks       int      `json:"audioTracks"`
	PriorUsageSeconds int64    `json:"priorUsageSeconds"`
	RequestID         string   `json:"-"`
}

func parsePriceEstimate(o object, raw json.RawMessage, requestID string) *PriceEstimate {
	return &PriceEstimate{
		rawJSON:           rawJSON{raw},
		Cents:             o.int("cents"),
		USD:               o.float("usd"),
		Currency:          o.str("currency"),
		BillableSeconds:   o.int("billableSeconds"),
		DurationSeconds:   o.optFloat("durationSeconds"),
		Tier:              o.str("tier"),
		Mode:              o.str("mode"),
		AudioTracks:       o.int("audioTracks"),
		PriorUsageSeconds: o.int64("priorUsageSeconds"),
		RequestID:         requestID,
	}
}

// RawFormats says which camera RAW families are enabled.
type RawFormats struct {
	R3D  bool `json:"r3d"`
	BRAW bool `json:"braw"`
	ARRI bool `json:"arri"`
}

// FormatLimits are the upload and duration limits.
type FormatLimits struct {
	StandardMaxBytes       *int64 `json:"standardMaxBytes,omitempty"`
	RawMaxBytes            *int64 `json:"rawMaxBytes,omitempty"`
	MaxDurationSec         *int   `json:"maxDurationSec,omitempty"`
	UploadURLExpirySeconds *int   `json:"uploadUrlExpirySeconds,omitempty"`
}

// Formats is GET /formats: accepted formats and limits.
type Formats struct {
	rawJSON
	Standard          []string          `json:"standard"`
	AudioOnly         []string          `json:"audioOnly"`
	Raw               RawFormats        `json:"raw"`
	RawExtensions     map[string]string `json:"rawExtensions"`
	Blocked           []string          `json:"blocked"`
	UnknownExtensions string            `json:"unknownExtensions,omitempty"`
	Limits            FormatLimits      `json:"limits"`
	RequestID         string            `json:"-"`
}

func parseFormats(o object, raw json.RawMessage, requestID string) *Formats {
	r, _ := o.objOrEmpty("raw")
	l, _ := o.objOrEmpty("limits")
	return &Formats{
		rawJSON:           rawJSON{raw},
		Standard:          o.strList("standard"),
		AudioOnly:         o.strList("audioOnly"),
		Raw:               RawFormats{R3D: r.bool("r3d"), BRAW: r.bool("braw"), ARRI: r.bool("arri")},
		RawExtensions:     o.strMap("rawExtensions"),
		Blocked:           o.strList("blocked"),
		UnknownExtensions: o.str("unknownExtensions"),
		Limits: FormatLimits{
			StandardMaxBytes:       l.optInt64("standardMaxBytes"),
			RawMaxBytes:            l.optInt64("rawMaxBytes"),
			MaxDurationSec:         l.optInt("maxDurationSec"),
			UploadURLExpirySeconds: l.optInt("uploadUrlExpirySeconds"),
		},
		RequestID: requestID,
	}
}

// ---------------------------------------------------------------------------------------------
// Webhooks

// WebhookEvent is a verified webhook delivery. ID is the webhook-id header: stable across
// retries of one event, so dedupe on it.
type WebhookEvent struct {
	rawJSON
	ID        string            `json:"-"`
	Type      string            `json:"type"`
	Timestamp string            `json:"timestamp"`
	Data      Job               `json:"data"`
	Links     map[string]string `json:"links"`
}

func parseWebhookEvent(o object, raw json.RawMessage, id string) *WebhookEvent {
	d, draw := o.objOrEmpty("data")
	return &WebhookEvent{
		rawJSON:   rawJSON{raw},
		ID:        id,
		Type:      o.str("type"),
		Timestamp: o.str("timestamp"),
		Data:      parseJob(d, draw, ""),
		Links:     o.strMap("links"),
	}
}

// WebhookDelivery is one entry of the webhook delivery log.
type WebhookDelivery struct {
	rawJSON
	ID          string `json:"id"`
	JobID       string `json:"jobId"`
	EventType   string `json:"eventType"`
	URLHost     string `json:"urlHost,omitempty"`
	Status      string `json:"status"`
	Attempts    int    `json:"attempts"`
	LastStatus  *int   `json:"lastStatus,omitempty"`
	LastError   string `json:"lastError,omitempty"`
	Disabled    bool   `json:"disabled"`
	DeliveredAt string `json:"deliveredAt,omitempty"`
	CreatedAt   string `json:"createdAt,omitempty"`
}

func parseWebhookDelivery(o object, raw json.RawMessage) WebhookDelivery {
	return WebhookDelivery{
		rawJSON:     rawJSON{raw},
		ID:          o.str("id"),
		JobID:       o.str("jobId"),
		EventType:   o.str("eventType"),
		URLHost:     o.str("urlHost"),
		Status:      o.str("status"),
		Attempts:    o.int("attempts"),
		LastStatus:  o.optInt("lastStatus"),
		LastError:   o.str("lastError"),
		Disabled:    o.bool("disabled"),
		DeliveredAt: o.str("deliveredAt"),
		CreatedAt:   o.str("createdAt"),
	}
}

// WebhookTestResult is POST /webhooks/test. StatusCode is 0 when the receiver gave no response.
type WebhookTestResult struct {
	rawJSON
	Delivered  bool   `json:"delivered"`
	StatusCode int    `json:"statusCode"`
	LatencyMs  *int   `json:"latencyMs,omitempty"`
	Error      string `json:"error,omitempty"`
	RequestID  string `json:"-"`
}

func parseWebhookTestResult(o object, raw json.RawMessage, requestID string) *WebhookTestResult {
	return &WebhookTestResult{
		rawJSON:    rawJSON{raw},
		Delivered:  o.bool("delivered"),
		StatusCode: o.int("statusCode"),
		LatencyMs:  o.optInt("latencyMs"),
		Error:      o.str("error"),
		RequestID:  requestID,
	}
}

func errNotObject(model string) error {
	return errors.New("framequery: " + model + " JSON must be an object")
}
