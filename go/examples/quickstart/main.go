// Command quickstart processes a file or URL and prints its transcript and scenes.
//
//	FRAMEQUERY_API_KEY=YOUR_API_KEY go run ./examples/quickstart interview.mp4
package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"time"

	framequery "github.com/framequery/framequery-go"
)

func main() {
	if len(os.Args) < 2 {
		log.Fatal("usage: quickstart <file or https:// URL>")
	}
	c := framequery.NewClient() // reads FRAMEQUERY_API_KEY
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Hour)
	defer cancel()

	// Keyless: what would this cost?
	if est, err := c.Pricing.Estimate(ctx, &framequery.EstimateParams{DurationSeconds: 3600}); err == nil {
		fmt.Printf("one hour of footage costs %d cents\n", est.Cents)
	}

	res, err := c.Process(ctx, os.Args[1], &framequery.ProcessParams{
		Metadata: map[string]string{"source": "quickstart"},
		OnProgress: func(j *framequery.Job) {
			fmt.Printf("  %s (vision %s, transcript %s)\n", j.State, j.Stages.Vision.Status, j.Stages.Transcript.Status)
		},
		OnUploadProgress: func(sent, total int64) {
			fmt.Printf("  uploaded %d/%d bytes\n", sent, total)
		},
	})
	var failed *framequery.JobFailedError
	switch {
	case errors.As(err, &failed):
		log.Fatalf("job %s failed: %s at %s", failed.Job.JobID, failed.Code, failed.Stage)
	case errors.Is(err, framequery.ErrRateLimit):
		var apiErr *framequery.APIError
		errors.As(err, &apiErr)
		log.Fatalf("rate limited; retry in %s (request %s)", apiErr.RetryAfter, apiErr.RequestID)
	case err != nil:
		log.Fatal(err)
	}

	if res.Transcript != nil {
		fmt.Println("Transcript:", res.Transcript.Text)
	}
	for _, s := range res.Scenes {
		fmt.Printf("[%6.1fs - %6.1fs] %s\n", s.StartTime, s.EndTime, s.Description)
	}
	srt, err := c.Jobs.TranscriptText(ctx, res.Job.JobID, framequery.FormatSRT, nil)
	if err == nil {
		fmt.Println(srt)
	}
}
