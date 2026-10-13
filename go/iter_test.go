//go:build go1.23

package framequery

import (
	"context"
	"testing"
)

// On Go 1.23+ ListAutoPaging is a range-over-func iterator (iter.Seq2[Job, error]).
func TestListAutoPagingRangeOverFunc(t *testing.T) {
	s := newScript(t,
		jsonMap{"status": float64(200), "body": jsonMap{"data": []any{jsonMap{"jobId": "a"}}, "hasMore": true, "nextCursor": "a"}},
		jsonMap{"status": float64(200), "body": jsonMap{"data": []any{jsonMap{"jobId": "b"}}, "hasMore": false, "nextCursor": nil}},
	)
	c := newTestClient(s, WithAPIKey("fq_x"))
	var ids []string
	for job, err := range c.Jobs.ListAutoPaging(context.Background(), &ListJobsParams{Limit: 1}) {
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, job.JobID)
	}
	if len(ids) != 2 || ids[0] != "a" || ids[1] != "b" {
		t.Errorf("ids = %v", ids)
	}
}
