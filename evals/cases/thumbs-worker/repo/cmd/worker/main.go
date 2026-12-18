package main

import (
	"log"
	"net/http"
	"os"

	"example.test/thumbs/internal/fetch"
	"example.test/thumbs/internal/stats"
)

func main() {
	counts := stats.New(os.Getenv("STATS_FILE"))
	http.HandleFunc("/batch", func(w http.ResponseWriter, r *http.Request) {
		urls, err := fetch.ReadBatch(r.Body)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		results := fetch.All(r.Context(), urls)
		counts.Add(len(results))
		w.WriteHeader(http.StatusAccepted)
	})
	http.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	log.Fatal(http.ListenAndServe(":8080", nil))
}
