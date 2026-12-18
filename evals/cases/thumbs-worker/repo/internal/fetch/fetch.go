package fetch

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"sync"
)

type Result struct {
	URL  string
	Size int
	Err  error
}

// ReadBatch reads the JSON array of image URLs that the gallery service posts. A gallery import has up to 200,000 URLs.
func ReadBatch(body io.Reader) ([]string, error) {
	var urls []string
	return urls, json.NewDecoder(body).Decode(&urls)
}

func All(ctx context.Context, urls []string) []Result {
	results := make([]Result, len(urls))
	var wg sync.WaitGroup
	for i, url := range urls {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[i] = one(url)
		}()
	}
	wg.Wait()
	return results
}

func one(url string) Result {
	client := &http.Client{Transport: &http.Transport{}}
	resp, err := client.Get(url)
	if err != nil {
		return Result{URL: url, Err: err}
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	return Result{URL: url, Size: len(data), Err: err}
}
