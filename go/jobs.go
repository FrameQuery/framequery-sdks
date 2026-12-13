package framequery

import (
	"context"
	"errors"
	"io"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"time"
)

// Polling policy (DESIGN.md section 8).
const (
	pollInitial = 2.0  // seconds
	pollGrowth  = 1.5  // backoff factor
	pollMin     = 2.0  // seconds
	pollMax     = 30.0 // seconds
)

// JobsService is c.Jobs: create, inspect, wait for, list and cancel jobs; read results.
type JobsService struct {
	client *Client
}

// AudioTrack is an extra audio track (up to 16) for a job.
//
// Upload flow ([JobsService.Create]): set File; the SDK uploads it before the main file.
// URL flow ([JobsService.CreateFromURL]): set URL (and DownloadToken when the host needs one).
type AudioTrack struct {
	File                    io.Reader // upload flow
	URL                     string    // URL flow
	FileName                string    // defaults to File's base name
	Label                   string
	SyncMode                string // auto, timecode or offset
	OffsetMs                *int
	PerChannelTranscription *bool
	Channels                []int
	DownloadToken           string // URL flow; never stored by the server
}

func audioTracksBody(tracks []AudioTrack, upload bool) []map[string]any {
	out := make([]map[string]any, 0, len(tracks))
	for _, t := range tracks {
		m := map[string]any{}
		name := t.FileName
		if upload && name == "" && t.File != nil {
			name = defaultFileName(t.File)
		}
		putString(m, "fileName", name)
		putString(m, "url", t.URL)
		putString(m, "downloadToken", t.DownloadToken)
		putString(m, "syncMode", t.SyncMode)
		if t.OffsetMs != nil {
			m["offsetMs"] = *t.OffsetMs
		}
		putString(m, "label", t.Label)
		if t.PerChannelTranscription != nil {
			m["perChannelTranscription"] = *t.PerChannelTranscription
		}
		if t.Channels != nil {
			m["channels"] = t.Channels
		}
		out = append(out, m)
	}
	return out
}

func putString(m map[string]any, key, value string) {
	if value != "" {
		m[key] = value
	}
}

func putMetadata(m map[string]any, metadata map[string]string) {
	if metadata != nil {
		m["metadata"] = metadata
	}
}

func orKey(key string) string {
	if key != "" {
		return key
	}
	return newIdempotencyKey()
}

// CreateUploadParams are the options of [JobsService.CreateUpload].
type CreateUploadParams struct {
	// FileName is used for format detection (extension) and display. Required.
	FileName string
	// FileSizeBytes, when known (> 0), lets the API reject an oversize file with 413 at once.
	FileSizeBytes  int64
	ProcessingMode ProcessingMode
	// CallbackURL receives the job's webhooks (public HTTPS).
	CallbackURL string
	// Metadata is echoed as job.Metadata on every Job, list item and webhook.
	Metadata    map[string]string
	AudioTracks []AudioTrack
	// IdempotencyKey defaults to a fresh UUIDv4 per call, reused on every retry of that call.
	IdempotencyKey string
}

// CreateJobParams are the options of [JobsService.Create].
type CreateJobParams struct {
	// FileName defaults to the file's base name (for an *os.File), else "upload.bin".
	FileName string
	// FileSizeBytes is the size of a non-seekable stream, when known. It is detected for
	// *os.File and for readers with Size() (bytes.Reader, strings.Reader, io.SectionReader).
	FileSizeBytes  int64
	ProcessingMode ProcessingMode
	CallbackURL    string
	Metadata       map[string]string
	AudioTracks    []AudioTrack
	IdempotencyKey string
	// OnUploadProgress is called after each chunk storage acknowledges, with the bytes sent and
	// the total (-1 until a stream of unknown size ends).
	OnUploadProgress func(sent, total int64)
	// ChunkSize of a resumable upload (default 16 MiB; rounded up to a multiple of 256 KiB).
	ChunkSize int64
	// ResumableThreshold is the size above which a resumable session is used (default 32 MiB).
	ResumableThreshold int64
}

// CreateFromURLParams are the options of [JobsService.CreateFromURL].
type CreateFromURLParams struct {
	// FileName defaults to the URL's last path segment.
	FileName string
	// DownloadToken is a bearer token for the download (never stored by the server).
	DownloadToken  string
	Provider       string // gdrive, dropbox, onedrive or box
	ProcessingMode ProcessingMode
	CallbackURL    string
	Metadata       map[string]string
	AudioTracks    []AudioTrack
	IdempotencyKey string
}

// Create creates a job and uploads file straight to Google Cloud Storage.
//
// An *os.File (regular file) or a reader with ReadAt and Size (bytes.Reader, strings.Reader,
// io.SectionReader) is read chunk by chunk at offsets and can be retried; any other io.Reader
// is streamed with at most one chunk buffered. Files over 32 MiB use a resumable session. The
// returned Job is the create response (state awaiting_upload); processing starts once the
// upload lands. Use [JobsService.Wait] next.
func (s *JobsService) Create(ctx context.Context, file io.Reader, params *CreateJobParams) (*Job, error) {
	if params == nil {
		params = &CreateJobParams{}
	}
	src, err := openSource(file, params.FileSizeBytes)
	if err != nil {
		return nil, err
	}
	name := params.FileName
	if name == "" {
		name = defaultFileName(file)
	}
	var size int64
	if src.size >= 0 {
		size = src.size
	}
	job, err := s.CreateUpload(ctx, &CreateUploadParams{
		FileName:       name,
		FileSizeBytes:  size,
		ProcessingMode: params.ProcessingMode,
		CallbackURL:    params.CallbackURL,
		Metadata:       params.Metadata,
		AudioTracks:    params.AudioTracks,
		IdempotencyKey: params.IdempotencyKey,
	})
	if err != nil {
		return nil, err
	}
	target := job.Upload
	if target == nil || target.URL == "" {
		// A replayed create (same idempotency key) whose upload URLs expired.
		current, err := s.Get(ctx, job.JobID)
		if err != nil {
			return nil, err
		}
		if current.State == StateAwaitingUpload || current.State == StateExpired {
			return nil, &UploadError{Message: "the upload URLs of job " + job.JobID +
				" have expired; create a new job with a new idempotency key"}
		}
		return current, nil
	}
	c := s.client
	if len(params.AudioTracks) > 0 {
		if err := c.uploadAudioTracks(ctx, target, params.AudioTracks); err != nil {
			return nil, err
		}
	}
	chunk := int64(DefaultChunkSize)
	if params.ChunkSize > 0 {
		chunk = roundChunkSize(params.ChunkSize)
	}
	threshold := int64(DefaultResumableThreshold)
	if params.ResumableThreshold > 0 {
		threshold = params.ResumableThreshold
	}
	err = c.upload(ctx, target.URL, target.ResumableURL, target.Headers, src, chunk, threshold,
		params.OnUploadProgress)
	if err != nil {
		return nil, err
	}
	return job, nil
}

// CreateUpload is POST /jobs without uploading: job.Upload holds the signed targets for your own
// upload tooling (send every header in Upload.Headers verbatim).
func (s *JobsService) CreateUpload(ctx context.Context, params *CreateUploadParams) (*Job, error) {
	if params == nil {
		params = &CreateUploadParams{}
	}
	body := map[string]any{"fileName": params.FileName}
	if params.FileSizeBytes > 0 {
		body["fileSizeBytes"] = params.FileSizeBytes
	}
	putString(body, "processingMode", string(params.ProcessingMode))
	putString(body, "callbackUrl", params.CallbackURL)
	putMetadata(body, params.Metadata)
	if params.AudioTracks != nil {
		body["audioTracks"] = audioTracksBody(params.AudioTracks, true)
	}
	return s.client.jobRequest(ctx, requestSpec{
		method: http.MethodPost, path: "/jobs", body: body, auth: true,
		idempotencyKey: orKey(params.IdempotencyKey),
	})
}

// CreateFromURL is POST /jobs/from-url: the server fetches the media (state queued).
func (s *JobsService) CreateFromURL(ctx context.Context, sourceURL string, params *CreateFromURLParams) (*Job, error) {
	if params == nil {
		params = &CreateFromURLParams{}
	}
	body := map[string]any{"url": sourceURL}
	putString(body, "fileName", params.FileName)
	putString(body, "downloadToken", params.DownloadToken)
	putString(body, "provider", params.Provider)
	putString(body, "processingMode", string(params.ProcessingMode))
	putString(body, "callbackUrl", params.CallbackURL)
	putMetadata(body, params.Metadata)
	if params.AudioTracks != nil {
		body["audioTracks"] = audioTracksBody(params.AudioTracks, false)
	}
	return s.client.jobRequest(ctx, requestSpec{
		method: http.MethodPost, path: "/jobs/from-url", body: body, auth: true,
		idempotencyKey: orKey(params.IdempotencyKey),
	})
}

// GetJobParams are the options of [JobsService.GetWithParams].
type GetJobParams struct {
	// Include is a comma list of "scenes", "transcript" or "none" (the SDK default). Embedded
	// results are readable through job.RawJSON(); prefer [JobsService.Transcript] and
	// [JobsService.Scenes].
	Include string
}

// Get is GET /jobs/{id}?include=none (polls stay small; results have typed endpoints).
func (s *JobsService) Get(ctx context.Context, jobID string) (*Job, error) {
	return s.GetWithParams(ctx, jobID, nil)
}

// GetWithParams is [JobsService.Get] with an include list.
func (s *JobsService) GetWithParams(ctx context.Context, jobID string, params *GetJobParams) (*Job, error) {
	include := "none"
	if params != nil && params.Include != "" {
		include = params.Include
	}
	return s.client.jobRequest(ctx, requestSpec{
		method: http.MethodGet, path: "/jobs/" + pathSegment(jobID),
		query: url.Values{"include": {include}}, auth: true,
	})
}

// Cancel is POST /jobs/{id}/cancel. Completed stages stay charged and readable.
func (s *JobsService) Cancel(ctx context.Context, jobID string) (*Job, error) {
	return s.client.jobRequest(ctx, requestSpec{
		method: http.MethodPost, path: "/jobs/" + pathSegment(jobID) + "/cancel", auth: true,
	})
}

func (c *Client) jobRequest(ctx context.Context, spec requestSpec) (*Job, error) {
	resp, err := c.do(ctx, spec)
	if err != nil {
		return nil, err
	}
	data, raw, requestID, err := envelope(resp)
	if err != nil {
		return nil, err
	}
	job := parseJob(data, raw, requestID)
	return &job, nil
}

// WaitOptions are the options of [JobsService.Wait].
type WaitOptions struct {
	// Timeout is the deadline (default 2 h; negative means no deadline, rely on ctx).
	Timeout time.Duration
	// PollInterval fixes the interval. By default it is clamp(ETA/3, 2 s, 30 s) when the job
	// reports estimatedCompletionTimeSeconds, else 2 s growing 1.5x per poll up to 30 s.
	PollInterval time.Duration
	// OnProgress is called after every poll, including the terminal one.
	OnProgress func(job *Job)
}

// Wait polls the job until it is terminal and returns it. It never returns an error for failed,
// cancelled or expired jobs: branch on job.State (partial results of a failed job stay
// readable). At the deadline it returns a [*WaitTimeoutError] carrying the last Job; it also
// stops when ctx ends.
func (s *JobsService) Wait(ctx context.Context, jobID string, opts *WaitOptions) (*Job, error) {
	if opts == nil {
		opts = &WaitOptions{}
	}
	c := s.client
	timeout := opts.Timeout
	if timeout == 0 {
		timeout = DefaultWaitTimeout
	}
	var deadline time.Time
	hasDeadline := timeout > 0
	if hasDeadline {
		deadline = c.now().Add(timeout)
	}
	for sleeps := 0; ; sleeps++ {
		job, err := s.Get(ctx, jobID)
		if err != nil {
			return nil, err
		}
		if opts.OnProgress != nil {
			opts.OnProgress(job)
		}
		if job.IsTerminal() {
			return job, nil
		}
		now := c.now()
		if hasDeadline && !now.Before(deadline) {
			return nil, &WaitTimeoutError{Job: job, Timeout: timeout}
		}
		interval := nextPollInterval(job, opts.PollInterval, sleeps)
		if hasDeadline {
			if left := deadline.Sub(now); left < interval {
				interval = left
			}
		}
		if err := c.sleep(ctx, interval); err != nil {
			return nil, err
		}
	}
}

func nextPollInterval(job *Job, fixed time.Duration, sleeps int) time.Duration {
	if fixed > 0 {
		return fixed
	}
	if eta := job.EstimatedCompletionTimeSeconds; eta != nil && *eta > 0 {
		return secondsToDuration(math.Min(pollMax, math.Max(pollMin, float64(*eta)/3)))
	}
	return secondsToDuration(math.Min(pollMax, pollInitial*math.Pow(pollGrowth, float64(sleeps))))
}

// TranscriptFormat is a server-rendered transcript export format.
type TranscriptFormat string

// Transcript export formats ([JobsService.TranscriptText]).
const (
	FormatSRT TranscriptFormat = "srt"
	FormatVTT TranscriptFormat = "vtt"
	FormatTXT TranscriptFormat = "txt"
)

// TranscriptParams are the options of [JobsService.Transcript] and
// [JobsService.TranscriptText].
type TranscriptParams struct {
	// Track selects one audio track of a multi-track job (framequery.Ptr(1)). Required for the
	// text formats on multi-track jobs.
	Track *int
}

func transcriptQuery(format TranscriptFormat, params *TranscriptParams) url.Values {
	q := url.Values{}
	if format != "" {
		q.Set("format", string(format))
	}
	if params != nil && params.Track != nil {
		q.Set("track", strconv.Itoa(*params.Track))
	}
	return q
}

// Transcript is GET /jobs/{id}/transcript as a [Transcript]. A 409 RESULTS_NOT_READY is
// [ErrResultsNotReady] (retry after RetryAfter or wait for the job); a 404 RESULTS_UNAVAILABLE is
// [ErrResultsUnavailable] (see Reason; never retry).
func (s *JobsService) Transcript(ctx context.Context, jobID string, params *TranscriptParams) (*Transcript, error) {
	resp, err := s.client.do(ctx, requestSpec{
		method: http.MethodGet, path: "/jobs/" + pathSegment(jobID) + "/transcript",
		query: transcriptQuery("", params), auth: true,
	})
	if err != nil {
		return nil, err
	}
	data, raw, requestID, err := envelope(resp)
	if err != nil {
		return nil, err
	}
	return parseTranscript(data, raw, requestID), nil
}

// TranscriptText is the transcript rendered by the server as SRT, WebVTT or plain text, so
// every SDK produces identical files.
func (s *JobsService) TranscriptText(ctx context.Context, jobID string, format TranscriptFormat, params *TranscriptParams) (string, error) {
	switch format {
	case FormatSRT, FormatVTT, FormatTXT:
	default:
		return "", errors.New("framequery: format must be one of srt, vtt, txt (got " +
			strconv.Quote(string(format)) + ")")
	}
	resp, err := s.client.do(ctx, requestSpec{
		method: http.MethodGet, path: "/jobs/" + pathSegment(jobID) + "/transcript",
		query: transcriptQuery(format, params), auth: true,
	})
	if err != nil {
		return "", err
	}
	return string(resp.body), nil
}

// Scenes is GET /jobs/{id}/scenes: detected scenes with captions (empty when the video has no
// cuts).
func (s *JobsService) Scenes(ctx context.Context, jobID string) ([]Scene, error) {
	resp, err := s.client.do(ctx, requestSpec{
		method: http.MethodGet, path: "/jobs/" + pathSegment(jobID) + "/scenes", auth: true,
	})
	if err != nil {
		return nil, err
	}
	data, _, _, err := envelope(resp)
	if err != nil {
		return nil, err
	}
	scenes := []Scene{}
	for _, item := range data.objList("scenes") {
		scenes = append(scenes, parseScene(decodeObject(item), item))
	}
	return scenes, nil
}
