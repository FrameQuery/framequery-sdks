package framequery

import (
	"context"
	"net/http"
	"net/url"
	"strconv"
)

// ListJobsParams are the options of [JobsService.List] and [JobsService.ListAutoPaging].
type ListJobsParams struct {
	// State filters by derived state.
	State JobState
	// Limit is the page size (1-100; server default 20).
	Limit int
	// Cursor starts at a page other than the first (a previous page's NextCursor).
	Cursor string
}

// JobPage is one page of [JobsService.List], newest first.
type JobPage struct {
	rawJSON
	Data       []Job
	HasMore    bool
	NextCursor string
	RequestID  string

	service *JobsService
	params  ListJobsParams
}

// HasNextPage reports whether [JobPage.NextPage] will fetch another page.
func (p *JobPage) HasNextPage() bool { return p.HasMore && p.NextCursor != "" }

// NextPage fetches the next page with the same filters, or returns nil, nil on the last page.
// Pages may be short or even empty while HasMore is true; keep going.
func (p *JobPage) NextPage(ctx context.Context) (*JobPage, error) {
	if !p.HasNextPage() {
		return nil, nil
	}
	params := p.params
	params.Cursor = p.NextCursor
	return p.service.List(ctx, &params)
}

// List is GET /jobs: the first page, newest first. Walk the rest with [JobPage.NextPage], or use
// [JobsService.ListAutoPaging].
func (s *JobsService) List(ctx context.Context, params *ListJobsParams) (*JobPage, error) {
	var p ListJobsParams
	if params != nil {
		p = *params
	}
	q := url.Values{}
	if p.State != "" {
		q.Set("state", string(p.State))
	}
	if p.Limit > 0 {
		q.Set("limit", strconv.Itoa(p.Limit))
	}
	if p.Cursor != "" {
		q.Set("cursor", p.Cursor)
	}
	resp, err := s.client.do(ctx, requestSpec{method: http.MethodGet, path: "/jobs", query: q, auth: true})
	if err != nil {
		return nil, err
	}
	items, top, err := envelopeList(resp)
	if err != nil {
		return nil, err
	}
	page := &JobPage{
		rawJSON:    rawJSON{cloneRaw(resp.body)},
		Data:       make([]Job, 0, len(items)),
		HasMore:    top.bool("hasMore"),
		RequestID:  top.str("requestId"),
		NextCursor: top.str("nextCursor"),
		service:    s,
		params:     p,
	}
	for _, item := range items {
		page.Data = append(page.Data, parseJob(decodeObject(item), item, ""))
	}
	return page, nil
}

// ListAutoPaging walks every job of every page, fetching pages lazily. On Go 1.23+ range over it:
//
//	for job, err := range c.Jobs.ListAutoPaging(ctx, &framequery.ListJobsParams{State: framequery.StateCompleted}) {
//		if err != nil {
//			return err
//		}
//		fmt.Println(job.JobID)
//	}
//
// The returned function has the shape of iter.Seq2[Job, error]; on Go 1.22 call it with a yield
// function. An error is yielded once, as the last element.
func (s *JobsService) ListAutoPaging(ctx context.Context, params *ListJobsParams) func(yield func(Job, error) bool) {
	return func(yield func(Job, error) bool) {
		page, err := s.List(ctx, params)
		for {
			if err != nil {
				yield(Job{}, err)
				return
			}
			for _, job := range page.Data {
				if !yield(job, nil) {
					return
				}
			}
			if !page.HasNextPage() {
				return
			}
			page, err = page.NextPage(ctx)
		}
	}
}
