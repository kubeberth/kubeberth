package server

import (
	"errors"
	"net/http"
	"strconv"
	"strings"
)

const (
	defaultOptionalPageLimit = 50
	maxOptionalPageLimit     = 500
	maxSafePageOffset        = 1_000_000_000
)

// listPage describes optional, backward-compatible pagination & search query parameters.
// When active is false (neither limit/pageSize nor offset/page was passed), list handlers
// return the complete collection unchanged so existing callers never see silent truncation.
type listPage struct {
	active bool
	limit  int
	offset int
	query  string
}

func isAllDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func parsePositiveIntClamped(raw string, fallback, maxVal int) int {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return fallback
	}
	v, err := strconv.Atoi(raw)
	if err != nil {
		if errors.Is(err, strconv.ErrRange) && isAllDigits(raw) {
			return maxVal
		}
		return fallback
	}
	if v <= 0 {
		return fallback
	}
	if v > maxVal {
		return maxVal
	}
	return v
}

func parseNonNegativeIntClamped(raw string, maxVal int) (int, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return 0, false
	}
	v, err := strconv.Atoi(raw)
	if err != nil {
		if errors.Is(err, strconv.ErrRange) && isAllDigits(raw) {
			return maxVal, true
		}
		return 0, false
	}
	if v < 0 {
		return 0, false
	}
	if v > maxVal {
		return maxVal, true
	}
	return v, true
}

func parseSafeOffset(rawOffset, rawPage string, limit int) int {
	if limit <= 0 {
		limit = defaultOptionalPageLimit
	}
	if v, ok := parseNonNegativeIntClamped(rawOffset, maxSafePageOffset); ok {
		return v
	}
	rawPage = strings.TrimSpace(rawPage)
	if rawPage == "" {
		return 0
	}
	p, err := strconv.Atoi(rawPage)
	if err != nil {
		if errors.Is(err, strconv.ErrRange) && isAllDigits(rawPage) {
			return maxSafePageOffset
		}
		return 0
	}
	if p <= 1 {
		return 0
	}
	// Guard against (p - 1) * limit integer overflow.
	if p-1 > maxSafePageOffset/limit {
		return maxSafePageOffset
	}
	return (p - 1) * limit
}

func parseListPage(r *http.Request, maxLimit int) listPage {
	if maxLimit <= 0 {
		maxLimit = maxOptionalPageLimit
	}
	q := r.URL.Query()
	lp := listPage{
		query: strings.ToLower(strings.TrimSpace(q.Get("q"))),
	}
	rawLimit := strings.TrimSpace(q.Get("limit"))
	if rawLimit == "" {
		rawLimit = strings.TrimSpace(q.Get("pageSize"))
	}
	rawOffset := strings.TrimSpace(q.Get("offset"))
	rawPage := strings.TrimSpace(q.Get("page"))

	if rawLimit == "" && rawOffset == "" && rawPage == "" {
		return lp
	}
	lp.active = true
	lp.limit = parsePositiveIntClamped(rawLimit, defaultOptionalPageLimit, maxLimit)
	lp.offset = parseSafeOffset(rawOffset, rawPage, lp.limit)
	return lp
}

func safeHasMore(offset, returned, total int) bool {
	if offset < 0 || returned < 0 || total <= 0 || offset >= total {
		return false
	}
	return returned < total-offset
}

func paginateSlice[T any](items []T, lp listPage) ([]T, int, bool) {
	total := len(items)
	if !lp.active {
		if items == nil {
			return []T{}, 0, false
		}
		return items, total, false
	}
	offset := lp.offset
	if offset < 0 {
		offset = 0
	}
	if offset >= total {
		return []T{}, total, false
	}
	remaining := total - offset
	take := lp.limit
	if take > remaining {
		take = remaining
	}
	sliced := items[offset : offset+take]
	return sliced, total, take < remaining
}

func writeListResponse[T any](w http.ResponseWriter, items []T, lp listPage) {
	sliced, total, hasMore := paginateSlice(items, lp)
	resp := map[string]any{
		"items": sliced,
		"total": total,
	}
	if lp.active {
		resp["limit"] = lp.limit
		resp["offset"] = lp.offset
		resp["hasMore"] = hasMore
	}
	writeJSON(w, http.StatusOK, resp)
}

func matchesAnyFold(needle string, fields ...string) bool {
	if needle == "" {
		return true
	}
	for _, f := range fields {
		if f != "" && strings.Contains(strings.ToLower(f), needle) {
			return true
		}
	}
	return false
}
