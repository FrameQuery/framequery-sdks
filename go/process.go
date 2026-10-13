package framequery

import (
	"context"
	"io"
	"os"
	"strings"
	"time"
)

// ProcessParams are the options of [Client.Process] and [Client.ProcessReader]: every create
// option plus the wait options.
type ProcessParams struct {
	ProcessingMode ProcessingMode
	CallbackURL    string
	Metadata       map[string]string
	AudioTracks    []AudioTrack
	IdempotencyKey string
	// FileName defaults to the file's base name (uploads) or the URL's last segment (URLs).
	FileName string
	// FileSizeBytes is the size of a stream the SDK cannot measure (uploads only).
	FileSizeBytes int64
	// DownloadToken and Provider apply to URL sources only.
	DownloadToken string
	Provider      string

	// Timeout is the wait deadline (default 2 h; negative means none).
	Timeout time.Duration
	// PollInterval fixes the polling interval (default adaptive, see [WaitOptions]).
	PollInterval time.Duration
	// OnProgress is called after every poll.
	OnProgress func(job *Job)
	// OnUploadProgress is called after each acknowledged upload chunk (total -1 while unknown).
	OnUploadProgress   func(sent, total int64)
	ChunkSize          int64
	ResumableThreshold int64
}

// IsURL reports whether src is dispatched to [JobsService.CreateFromURL] by [Client.Process]: a
// string starting with http:// or https:// (case-insensitive).
func IsURL(src string) bool {
	s := strings.ToLower(src)
	return strings.HasPrefix(s, "http://") || strings.HasPrefix(s, "https://")
}

// Process creates a job, waits for it and fetches its results. src is an http(s) URL (fetched by
// the server) or a local file path (uploaded straight to cloud storage). Use
// [Client.ProcessReader] for any other io.Reader.
//
// It returns a [*JobFailedError] (failed or expired), [*JobCancelledError] or
// [*WaitTimeoutError]. A stage that did not run gives a nil Transcript or nil Scenes.
func (c *Client) Process(ctx context.Context, src string, params *ProcessParams) (*ProcessResult, error) {
	if params == nil {
		params = &ProcessParams{}
	}
	if IsURL(src) {
		job, err := c.Jobs.CreateFromURL(ctx, src, &CreateFromURLParams{
			FileName:       params.FileName,
			DownloadToken:  params.DownloadToken,
			Provider:       params.Provider,
			ProcessingMode: params.ProcessingMode,
			CallbackURL:    params.CallbackURL,
			Metadata:       params.Metadata,
			AudioTracks:    params.AudioTracks,
			IdempotencyKey: params.IdempotencyKey,
		})
		if err != nil {
			return nil, err
		}
		return c.finish(ctx, job.JobID, params)
	}
	f, err := os.Open(src)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return c.ProcessReader(ctx, f, params)
}

// ProcessReader is [Client.Process] for an upload from r (see [JobsService.Create] for which
// readers are seekable).
func (c *Client) ProcessReader(ctx context.Context, r io.Reader, params *ProcessParams) (*ProcessResult, error) {
	if params == nil {
		params = &ProcessParams{}
	}
	job, err := c.Jobs.Create(ctx, r, &CreateJobParams{
		FileName:           params.FileName,
		FileSizeBytes:      params.FileSizeBytes,
		ProcessingMode:     params.ProcessingMode,
		CallbackURL:        params.CallbackURL,
		Metadata:           params.Metadata,
		AudioTracks:        params.AudioTracks,
		IdempotencyKey:     params.IdempotencyKey,
		OnUploadProgress:   params.OnUploadProgress,
		ChunkSize:          params.ChunkSize,
		ResumableThreshold: params.ResumableThreshold,
	})
	if err != nil {
		return nil, err
	}
	return c.finish(ctx, job.JobID, params)
}

func (c *Client) finish(ctx context.Context, jobID string, params *ProcessParams) (*ProcessResult, error) {
	job, err := c.Jobs.Wait(ctx, jobID, &WaitOptions{
		Timeout:      params.Timeout,
		PollInterval: params.PollInterval,
		OnProgress:   params.OnProgress,
	})
	if err != nil {
		return nil, err
	}
	switch job.State {
	case StateCancelled:
		return nil, &JobCancelledError{Job: job}
	case StateCompleted:
	default:
		return nil, newJobFailedError(job)
	}
	result := &ProcessResult{Job: job}
	if job.Stages.Transcript.Status == "completed" {
		if result.Transcript, err = c.Jobs.Transcript(ctx, job.JobID, nil); err != nil {
			return nil, err
		}
	}
	if job.Stages.Vision.Status == "completed" {
		if result.Scenes, err = c.Jobs.Scenes(ctx, job.JobID); err != nil {
			return nil, err
		}
	}
	return result, nil
}
