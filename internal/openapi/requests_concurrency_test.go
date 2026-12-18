package openapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/kubeberth/kubeberth/internal/store"
	"github.com/kubeberth/kubeberth/internal/testutil"
)

func TestConcurrentResourceRequests(t *testing.T) {
	testutil.Stores(t, func(t *testing.T, a, b store.Repository) {
		handlers := []*Handler{NewHandler(a, nil, nil, nil, nil, ""), NewHandler(b, nil, nil, nil, nil, "")}
		post := func(h *Handler, cluster, space, member string) *httptest.ResponseRecorder {
			tc := &tokenContext{Token: &store.KubeconfigToken{MemberID: member, Permissions: store.PermissionsFromPreset("deploy")}, Cluster: &store.Cluster{ID: cluster, Env: "prod"}, Space: &store.Space{ID: space}}
			r := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"type":"storage","volumeName":"shared-data","size":"20Gi"}`))
			w := httptest.NewRecorder()
			h.handleCreateRequest(w, r.WithContext(context.WithValue(r.Context(), authCtxKey{}, tc)))
			return w
		}
		var wg sync.WaitGroup
		codes := make(chan int, 16)
		ids := make(chan string, 16)
		for i := 0; i < 16; i++ {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				w := post(handlers[i%2], "cluster-a", "space-a", "member-a")
				codes <- w.Code
				var body struct{ Request store.ResourceRequest }
				json.Unmarshal(w.Body.Bytes(), &body)
				ids <- body.Request.ID
			}(i)
		}
		wg.Wait()
		close(codes)
		close(ids)
		created := 0
		for code := range codes {
			if code == 201 {
				created++
			} else if code != 200 {
				t.Errorf("unexpected status %d", code)
			}
		}
		if created != 1 {
			t.Fatalf("created %d requests", created)
		}
		unique := map[string]bool{}
		for id := range ids {
			unique[id] = true
		}
		if len(unique) != 1 || unique[""] {
			t.Fatal("duplicate submissions did not return one request")
		}
		for _, scope := range [][3]string{{"cluster-a", "space-b", "member-a"}, {"cluster-b", "space-a", "member-a"}, {"cluster-a", "space-a", "member-b"}} {
			if w := post(handlers[1], scope[0], scope[1], scope[2]); w.Code != 201 {
				t.Fatalf("independent scope returned %d", w.Code)
			}
		}
		items, err := a.ListResourceRequests(context.Background(), "", "", "")
		if err != nil || len(items) != 4 {
			t.Fatal("scope isolation failed")
		}
	})
}
