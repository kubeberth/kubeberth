package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
)

func TestV03FirstBootSetupAndScaleFlows(t *testing.T) {
	st := store.NewMemoryStore()
	defer st.Close()
	auth := ext.NewLocalAuthProvider(st)
	// No password passed -> must NOT create default admin!
	_, _, created, err := auth.EnsureDefaults(context.Background(), "admin", "")
	if err != nil {
		t.Fatalf("EnsureDefaults failed: %v", err)
	}
	if created {
		t.Fatalf("expected EnsureDefaults with empty password NOT to auto-create admin")
	}

	srv := New(Config{Mode: "control"}, st, k8s.NewManager(), ext.NewRegistry(auth))
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Auth status must report initialized=false
	resp, err := http.Get(ts.URL + "/api/v1/auth/status")
	if err != nil {
		t.Fatal(err)
	}
	var stBody struct {
		Initialized bool `json:"initialized"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&stBody)
	_ = resp.Body.Close()
	if stBody.Initialized {
		t.Fatalf("expected initialized=false before setup")
	}

	// 2. First-boot setup registers initial admin and returns session token
	setupPayload := `{"username":"boss","displayName":"Platform Boss","password":"secret123"}`
	resp, err = http.Post(ts.URL+"/api/v1/auth/setup", "application/json", bytes.NewBufferString(setupPayload))
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 from setup, got %d", resp.StatusCode)
	}
	var setupRes struct {
		Token string `json:"token"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&setupRes)
	_ = resp.Body.Close()
	if setupRes.Token == "" {
		t.Fatalf("expected non-empty session token from setup")
	}

	// 3. Second setup attempt must be locked with 403
	resp, err = http.Post(ts.URL+"/api/v1/auth/setup", "application/json", bytes.NewBufferString(setupPayload))
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 on second setup call, got %d", resp.StatusCode)
	}

	doAuthed := func(method, path, body string) *http.Response {
		req, _ := http.NewRequest(method, ts.URL+path, bytes.NewBufferString(body))
		req.Header.Set("Authorization", "Bearer "+setupRes.Token)
		req.Header.Set("Content-Type", "application/json")
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}

	// 4. CSV Batch Import
	csvBody := `{"csvText":"username,displayName,team,role\nalice,Alice PM,default,pm\nbob,Bob Dev,default,dev\nalice,Dup,default,pm","defaultTeamId":"default"}`
	rCSV := doAuthed(http.MethodPost, "/api/v1/members/import-csv", csvBody)
	var csvRes struct {
		Created int `json:"created"`
		Skipped int `json:"skipped"`
	}
	_ = json.NewDecoder(rCSV.Body).Decode(&csvRes)
	_ = rCSV.Body.Close()
	if csvRes.Created != 2 || csvRes.Skipped != 1 {
		t.Fatalf("unexpected csv import result: %+v", csvRes)
	}

	// 5. Team Invite -> Portal Preview -> Portal Join -> 1-Click Offboard
	rInv := doAuthed(http.MethodPost, "/api/v1/invites", `{"teamId":"default","role":"pm","maxUses":10,"expiresInDays":7}`)
	var invRes struct {
		Invite struct {
			Code string `json:"code"`
		} `json:"invite"`
	}
	_ = json.NewDecoder(rInv.Body).Decode(&invRes)
	_ = rInv.Body.Close()
	if invRes.Invite.Code == "" {
		t.Fatalf("expected generated invite code")
	}

	rJoin, err := http.Post(ts.URL+"/api/v1/portal/join", "application/json",
		bytes.NewBufferString(`{"inviteCode":"`+invRes.Invite.Code+`","username":"carol","displayName":"Carol PM","password":"password123"}`))
	if err != nil {
		t.Fatal(err)
	}
	var joinRes struct {
		Token string `json:"token"`
		User  struct {
			UserID string `json:"id"`
			Role   string `json:"role"`
		} `json:"user"`
	}
	_ = json.NewDecoder(rJoin.Body).Decode(&joinRes)
	_ = rJoin.Body.Close()
	if rJoin.StatusCode != http.StatusOK || joinRes.User.Role != "pm" {
		t.Fatalf("expected portal join 200 with role pm, got %d %+v", rJoin.StatusCode, joinRes)
	}

	// Offboard Carol -> must disable & invalidate her session!
	rOff := doAuthed(http.MethodPost, "/api/v1/members/"+joinRes.User.UserID+"/offboard", `{}`)
	if rOff.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on offboard, got %d", rOff.StatusCode)
	}
	_ = rOff.Body.Close()

	reqCarol, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/portal/me", nil)
	reqCarol.Header.Set("Authorization", "Bearer "+joinRes.Token)
	rCarol, _ := http.DefaultClient.Do(reqCarol)
	_ = rCarol.Body.Close()
	if rCarol.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for offboarded member session, got %d", rCarol.StatusCode)
	}
}
