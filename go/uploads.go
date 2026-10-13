package framequery

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Upload policy (DESIGN.md section 9).
const (
	// DefaultChunkSize is the resumable chunk size (a multiple of 256 KiB).
	DefaultChunkSize = 16 << 20
	// DefaultResumableThreshold is the size above which a resumable session is used.
	DefaultResumableThreshold = 32 << 20

	chunkGranularity = 256 << 10
	uploadMaxRetries = 5
	uploadTimeout    = 10 * time.Minute
)

func roundChunkSize(n int64) int64 {
	if n <= 0 {
		return DefaultChunkSize
	}
	return (n + chunkGranularity - 1) / chunkGranularity * chunkGranularity
}

// uploadSource is a seekable source (ra != nil: read [start, end) at offsets) or a stream.
type uploadSource struct {
	size int64 // -1 while unknown
	ra   io.ReaderAt
	base int64
	r    io.Reader
}

func (s *uploadSource) seekable() bool { return s.ra != nil }

type sizedReaderAt interface {
	io.ReaderAt
	Size() int64
}

// openSource classifies r. sizeHint (> 0) is the length of a stream whose size the SDK cannot
// detect.
func openSource(r io.Reader, sizeHint int64) (*uploadSource, error) {
	if r == nil {
		return nil, errors.New("framequery: file is nil")
	}
	if f, ok := r.(*os.File); ok {
		if fi, err := f.Stat(); err == nil && fi.Mode().IsRegular() {
			if pos, err := f.Seek(0, io.SeekCurrent); err == nil {
				return &uploadSource{size: fi.Size() - pos, ra: f, base: pos}, nil
			}
		}
	} else if s, ok := r.(sizedReaderAt); ok {
		return &uploadSource{size: s.Size(), ra: s}, nil
	}
	size := int64(-1)
	if sizeHint > 0 {
		size = sizeHint
	}
	return &uploadSource{size: size, r: r}, nil
}

func defaultFileName(r any) string {
	if n, ok := r.(interface{ Name() string }); ok {
		name := n.Name()
		if name != "" && !strings.HasPrefix(name, "<") {
			if base := filepath.Base(name); base != "." && base != string(filepath.Separator) {
				return base
			}
		}
	}
	return "upload.bin"
}

// ---------------------------------------------------------------------------------------------
// One storage request

type bodyKind int

const (
	bodyNone bodyKind = iota
	bodyRange
	bodyBytes
	bodyStream
)

type uploadBody struct {
	kind       bodyKind
	start, end int64
	data       []byte
}

type uploadOutcome struct {
	status int
	header http.Header
	sent   int64 // bytes streamed (bodyStream only)
	err    error // transport error: no response
}

func (o uploadOutcome) ok() bool     { return o.err == nil && (o.status == 200 || o.status == 201) }
func (o uploadOutcome) exists() bool { return o.err == nil && o.status == 412 }
func (o uploadOutcome) is308() bool  { return o.err == nil && o.status == 308 }

// retryable: no response, 408, 429 or 5xx.
func (o uploadOutcome) retryable() bool {
	return o.err != nil || o.status == 408 || o.status == 429 || (o.status >= 500 && o.status <= 599)
}

func (o uploadOutcome) fail(offset int64, what string) error {
	if o.err != nil {
		return &UploadError{Message: what + " failed: " + o.err.Error(), Offset: offset, Err: o.err}
	}
	return &UploadError{
		Message: fmt.Sprintf("%s failed with HTTP %d at byte %d", what, o.status, offset),
		Status:  o.status,
		Offset:  offset,
	}
}

type countingReader struct {
	r io.Reader
	n int64
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}

// send performs one storage request. It carries exactly the given headers (the signed ones,
// verbatim, on the single PUT and the session start; protocol headers otherwise), the length and
// the user agent: never the API key or the client's default headers. The error is non-nil only
// when ctx ended.
func (c *Client) send(ctx context.Context, method, target string, headers map[string]string, length int64, body uploadBody, src *uploadSource) (uploadOutcome, error) {
	rctx, cancel := context.WithTimeout(ctx, uploadTimeout)
	defer cancel()
	var reader io.Reader
	var counter *countingReader
	switch body.kind {
	case bodyRange:
		if body.end > body.start {
			reader = io.NewSectionReader(src.ra, src.base+body.start, body.end-body.start)
		}
	case bodyBytes:
		if len(body.data) > 0 {
			reader = bytes.NewReader(body.data)
		}
	case bodyStream:
		counter = &countingReader{r: src.r}
		reader = counter
	}
	req, err := http.NewRequestWithContext(rctx, method, target, reader)
	if err != nil {
		return uploadOutcome{err: err}, nil
	}
	for name, value := range headers {
		req.Header[name] = []string{value} // verbatim: these headers are signed
	}
	req.Header.Set("User-Agent", userAgent)
	req.ContentLength = length
	if reader == nil {
		req.Body = nil
		req.ContentLength = 0
	}
	resp, err := c.uploadHTTP.Do(req)
	var out uploadOutcome
	if err == nil {
		_, _ = io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		out = uploadOutcome{status: resp.StatusCode, header: resp.Header}
	} else {
		if ctx.Err() != nil {
			return uploadOutcome{}, ctx.Err()
		}
		out = uploadOutcome{err: err}
	}
	if counter != nil {
		out.sent = counter.n
	}
	if c.logger != nil {
		// The query string of a signed URL is a credential: never log it.
		path, _, _ := strings.Cut(target, "?")
		c.logger.Debug("framequery: upload", "method", method, "url", path, "status", out.status,
			"error", out.err)
	}
	return out, nil
}

// ---------------------------------------------------------------------------------------------
// The upload algorithm (DESIGN.md section 9)

type progressFunc func(sent, total int64)

func (p progressFunc) report(sent, total int64) {
	if p != nil {
		p(sent, total)
	}
}

func (c *Client) upload(ctx context.Context, putURL, resumableURL string, headers map[string]string, src *uploadSource, chunkSize, threshold int64, progress progressFunc) error {
	if (src.size >= 0 && src.size <= threshold) || resumableURL == "" {
		return c.uploadSingle(ctx, putURL, headers, src, progress)
	}
	return c.uploadResumable(ctx, resumableURL, headers, src, chunkSize, progress)
}

// uploadSingle is one PUT with the signed headers, retried from byte 0 when the source is
// seekable.
func (c *Client) uploadSingle(ctx context.Context, target string, headers map[string]string, src *uploadSource, progress progressFunc) error {
	failures := 0
	for {
		body := uploadBody{kind: bodyStream}
		if src.seekable() {
			body = uploadBody{kind: bodyRange, start: 0, end: src.size}
		}
		out, err := c.send(ctx, http.MethodPut, target, headers, src.size, body, src)
		if err != nil {
			return err
		}
		if out.ok() || out.exists() {
			sent := src.size
			if sent < 0 {
				sent = out.sent
			}
			progress.report(sent, sent)
			return nil
		}
		if src.seekable() && out.retryable() && failures < uploadMaxRetries {
			failures++
			if err := c.sleep(ctx, c.backoff(failures)); err != nil {
				return err
			}
			continue
		}
		return out.fail(0, "Upload")
	}
}

var rangeHeader = regexp.MustCompile(`bytes=(\d+)-(\d+)`)

// persisted is the next offset from a 308's "Range: bytes=0-<n>" (no header: nothing persisted).
func persisted(out uploadOutcome) int64 {
	m := rangeHeader.FindStringSubmatch(out.header.Get("Range"))
	if m == nil {
		return 0
	}
	n, err := strconv.ParseInt(m[2], 10, 64)
	if err != nil {
		return 0
	}
	return n + 1
}

func (c *Client) uploadResumable(ctx context.Context, target string, headers map[string]string, src *uploadSource, chunkSize int64, progress progressFunc) error {
	// 1. Open the session.
	start := make(map[string]string, len(headers)+1)
	for k, v := range headers {
		start[k] = v
	}
	start["x-goog-resumable"] = "start"
	var session string
	for failures := 0; ; {
		out, err := c.send(ctx, http.MethodPost, target, start, 0, uploadBody{kind: bodyNone}, src)
		if err != nil {
			return err
		}
		if out.exists() {
			if src.size >= 0 {
				progress.report(src.size, src.size)
			}
			return nil
		}
		if out.ok() {
			session = out.header.Get("Location")
			if session == "" {
				return &UploadError{Message: "the resumable session start returned no Location header", Status: out.status}
			}
			break
		}
		if out.retryable() && failures < uploadMaxRetries {
			failures++
			if err := c.sleep(ctx, c.backoff(failures)); err != nil {
				return err
			}
			continue
		}
		return out.fail(0, "Resumable session start")
	}

	// 2. Send chunks.
	total := src.size // -1 while a stream's length is unknown
	var offset, acknowledged int64
	failures := 0
	var buf []byte
	var bufStart int64
	eof := false
	knownTotal := func() string {
		if total >= 0 {
			return strconv.FormatInt(total, 10)
		}
		return "*"
	}

	for {
		var body uploadBody
		var end int64
		if src.seekable() {
			end = min(offset+chunkSize, total)
			body = uploadBody{kind: bodyRange, start: offset, end: end}
		} else {
			if offset < bufStart {
				return &UploadError{Message: "storage asked to resend bytes a non-seekable stream no longer holds", Offset: offset}
			}
			buf = buf[offset-bufStart:]
			bufStart = offset
			// Hold one chunk plus one byte, so we know whether this chunk is the last one.
			for int64(len(buf)) < chunkSize+1 && !eof {
				piece := make([]byte, chunkSize+1-int64(len(buf)))
				n, err := io.ReadFull(src.r, piece)
				buf = append(buf, piece[:n]...)
				if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
					eof = true
				} else if err != nil {
					return &UploadError{Message: "reading the upload source failed: " + err.Error(), Offset: offset, Err: err}
				}
			}
			if eof {
				length := bufStart + int64(len(buf))
				if total >= 0 && total != length {
					return &UploadError{
						Message: fmt.Sprintf("the stream ended after %d bytes; FileSizeBytes said %d", length, total),
						Offset:  offset,
					}
				}
				total = length
			}
			n := min(chunkSize, int64(len(buf)))
			body = uploadBody{kind: bodyBytes, data: buf[:n]}
			end = offset + n
		}

		contentRange := "bytes */" + knownTotal()
		if end > offset {
			contentRange = fmt.Sprintf("bytes %d-%d/%s", offset, end-1, knownTotal())
		}
		out, err := c.send(ctx, http.MethodPut, session, map[string]string{"Content-Range": contentRange},
			end-offset, body, src)
		if err != nil {
			return err
		}

		if out.is308() {
			offset = persisted(out)
			if offset > acknowledged {
				acknowledged = offset
				failures = 0
				progress.report(offset, total)
			}
			continue
		}

		if !out.ok() && out.retryable() {
			// Back off, then ask storage how much it has (DESIGN.md 9, step 4).
			for {
				failures++
				if failures > uploadMaxRetries {
					return out.fail(offset, "Upload")
				}
				if err := c.sleep(ctx, c.backoff(failures)); err != nil {
					return err
				}
				out, err = c.send(ctx, http.MethodPut, session,
					map[string]string{"Content-Range": "bytes */" + knownTotal()}, 0, uploadBody{kind: bodyNone}, src)
				if err != nil {
					return err
				}
				if out.ok() || out.exists() || out.is308() {
					break
				}
				if !out.retryable() {
					return out.fail(offset, "Upload status query")
				}
			}
			if out.is308() {
				offset = persisted(out)
				if offset > acknowledged {
					acknowledged = offset
					failures = 0
					progress.report(offset, total)
				}
				continue
			}
		}

		if out.ok() || out.exists() {
			if total < 0 { // finished by a status query before we saw EOF
				total = max(acknowledged, end)
			}
			if total > acknowledged || total == 0 {
				progress.report(total, total)
			}
			return nil
		}

		return out.fail(offset, "Upload")
	}
}

// uploadAudioTracks uploads each track file with one PUT to its signed URL, before the main
// file (processing starts when the main upload lands).
func (c *Client) uploadAudioTracks(ctx context.Context, target *UploadTarget, tracks []AudioTrack) error {
	urls := map[int]string{}
	for _, u := range target.AudioTrackUploadURLs {
		urls[u.Index] = u.UploadURL
	}
	for i, track := range tracks {
		if track.File == nil {
			continue
		}
		u := urls[i]
		if u == "" {
			return &UploadError{Message: fmt.Sprintf("the create response carried no upload URL for audio track %d", i)}
		}
		src, err := openSource(track.File, 0)
		if err != nil {
			return err
		}
		if err := c.uploadSingle(ctx, u, target.AudioUploadHeaders, src, nil); err != nil {
			return err
		}
	}
	return nil
}
