// Command webhook_server receives FrameQuery webhooks with net/http.
//
//	FRAMEQUERY_WEBHOOK_SECRET=whsec_... go run ./examples/webhook_server
package main

import (
	"errors"
	"io"
	"log"
	"net/http"

	framequery "github.com/framequery/framequery-go"
)

func main() {
	http.HandleFunc("/webhooks/framequery", func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(io.LimitReader(r.Body, 10<<20)) // verify the raw bytes
		if err != nil {
			http.Error(w, "read error", http.StatusBadRequest)
			return
		}
		event, err := framequery.UnwrapWebhook(body, r.Header, "") // FRAMEQUERY_WEBHOOK_SECRET
		var verr *framequery.WebhookVerificationError
		if errors.As(err, &verr) {
			http.Error(w, verr.Reason, http.StatusBadRequest)
			return
		} else if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		// Respond 2xx within 10 s and do the work asynchronously; dedupe on event.ID.
		go func() {
			log.Printf("%s %s: job %s is %s", event.ID, event.Type, event.Data.JobID, event.Data.State)
		}()
		w.WriteHeader(http.StatusNoContent)
	})
	log.Fatal(http.ListenAndServe(":8080", nil))
}
