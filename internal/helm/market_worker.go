package helm

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"runtime"
	"syscall"
	"time"
)

const marketWorkerFlag = "--internal-inspect-market-chart"

var marketWorkers = make(chan struct{}, 2)

type marketResult struct {
	Inspection *MarketInspection `json:"inspection,omitempty"`
	Error      string            `json:"error,omitempty"`
}

// InspectMarketChartIsolated runs a preview with bounded concurrency and time.
// Helm's template engine has no cancellation mechanism within a render.
func InspectMarketChartIsolated(ctx context.Context, data []byte, release, namespace string) (*MarketInspection, error) {
	if len(data) == 0 || len(data) > MaxMarketChartBytes {
		return nil, errors.New("expected a nonempty Helm chart of at most 16 MiB")
	}
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	select {
	case marketWorkers <- struct{}{}:
		defer func() { <-marketWorkers }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	executable, err := os.Executable()
	if err != nil {
		return nil, errors.New("market preview worker unavailable")
	}
	cmd := exec.CommandContext(ctx, executable, marketWorkerFlag, release, namespace)
	cmd.Env = []string{"GOMEMLIMIT=192MiB", "GOMAXPROCS=1"}
	cmd.Stdin = bytes.NewReader(data)
	cmd.Stderr = io.Discard
	out, err := cmd.Output()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	var res marketResult
	if err != nil || json.Unmarshal(out, &res) != nil {
		return nil, errors.New("market preview failed or exceeded resource limits")
	}
	if res.Error != "" {
		return nil, errors.New(res.Error)
	}
	if res.Inspection == nil {
		return nil, errors.New("empty market preview")
	}
	return res.Inspection, nil
}

// RunMarketWorker handles exactly the private invocation before server setup.
// Its input is the compressed chart on stdin. Output is a public summary or a
// fixed validation message. No environment, credentials or cluster config are needed.
func RunMarketWorker() (handled bool) {
	if len(os.Args) != 4 || os.Args[1] != marketWorkerFlag {
		return false
	}
	result := marketResult{Error: "market preview failed"}
	defer func() {
		if recover() != nil {
			handled = true
			result = marketResult{Error: "invalid market chart"}
		}
		_ = json.NewEncoder(os.Stdout).Encode(result)
	}()
	if runtime.GOOS == "linux" {
		// Constrain anonymous allocations as well as the Go heap. RLIMIT_AS
		// would also count the Go runtime's large virtual address reservations.
		var lim syscall.Rlimit
		if syscall.Getrlimit(syscall.RLIMIT_DATA, &lim) != nil {
			return true
		}
		lim.Cur = min(lim.Cur, 384<<20)
		lim.Max = lim.Cur
		if syscall.Setrlimit(syscall.RLIMIT_DATA, &lim) != nil {
			return true
		}
	}
	data, err := io.ReadAll(io.LimitReader(os.Stdin, MaxMarketChartBytes+1))
	if err != nil {
		return true
	}
	inspection, err := InspectMarketChart(data, os.Args[2], os.Args[3])
	if err != nil {
		result.Error = err.Error()
	} else {
		result = marketResult{Inspection: inspection}
	}
	return true
}
