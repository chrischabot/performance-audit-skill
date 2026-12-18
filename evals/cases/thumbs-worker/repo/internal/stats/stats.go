package stats

import (
	"os"
	"strconv"
	"sync"
)

type Counter struct {
	mu    sync.Mutex
	file  string
	total int
}

func New(file string) *Counter { return &Counter{file: file} }

// Add is called once for each batch, a few times an hour.
func (c *Counter) Add(n int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.total += n
	_ = os.WriteFile(c.file, []byte(strconv.Itoa(c.total)), 0o644)
}
