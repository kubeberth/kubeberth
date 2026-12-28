package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/store"
)

func TestTokenSummaryScaleIsolationAndPayloadReduction(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "kb-tokens.db")
	st, err := store.OpenSQLStore("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer st.Close()

	srv := &Server{store: st}
	now := time.Now().UTC()
	expSoon := now.Add(48 * time.Hour)
	expLater := now.Add(30 * 24 * time.Hour)
	expPast := now.Add(-24 * time.Hour)

	const (
		totalTokens = 2500
		numSpaces   = 200
		numTeams    = 80
	)
	wantTotal, wantActive, wantSoon := 0, 0, 0
	wantC1Total, wantC1Active, wantC1Soon := 0, 0, 0
	wantLeadTotal, wantLeadActive, wantLeadSoon := 0, 0, 0
	wantMemberTotal, wantMemberActive, wantMemberSoon := 0, 0, 0

	for i := 0; i < totalTokens; i++ {
		spIdx := i % numSpaces
		tmIdx := spIdx % numTeams
		clusterID := "c1"
		if spIdx%2 == 1 {
			clusterID = "c2"
		}
		teamID := fmt.Sprintf("team-%02d", tmIdx)
		spaceID := fmt.Sprintf("space-%03d", spIdx)
		memberID := fmt.Sprintf("member-%04d", i%1500)

		tk := &store.KubeconfigToken{
			ID:          fmt.Sprintf("tok-%04d", i),
			Name:        fmt.Sprintf("agent-pack-%04d", i),
			MemberID:    memberID,
			Username:    fmt.Sprintf("user-%04d", i%1500),
			DisplayName: fmt.Sprintf("Developer %04d", i%1500),
			TeamID:      teamID,
			TeamName:    "Team " + teamID,
			ClusterID:   clusterID,
			ClusterName: "Cluster " + clusterID,
			SpaceID:     spaceID,
			SpaceName:   "Space " + spaceID,
			Namespace:   "dev-" + spaceID,
			Permissions: store.PermissionsFromPreset("deploy"),
			TokenHash:   fmt.Sprintf("hash-%04d", i),
			TokenPrefix: "kb_tok_xxxx",
			CreatedAt:   now,
		}
		switch i % 10 {
		case 0: // revoked
			tk.Revoked = true
		case 1: // expired
			tcopy := expPast
			tk.ExpiresAt = &tcopy
		case 2: // active expiring soon (within 7d)
			tcopy := expSoon
			tk.ExpiresAt = &tcopy
		default: // active > 7d
			tcopy := expLater
			tk.ExpiresAt = &tcopy
		}
		if err := st.CreateKubeconfigToken(ctx, tk); err != nil {
			t.Fatalf("seed token %d: %v", i, err)
		}

		isActive := !tk.Revoked && (tk.ExpiresAt == nil || tk.ExpiresAt.After(now))
		isSoon := isActive && tk.ExpiresAt != nil && !tk.ExpiresAt.After(now.Add(7*24*time.Hour))
		wantTotal++
		if isActive {
			wantActive++
		}
		if isSoon {
			wantSoon++
		}
		if clusterID == "c1" {
			wantC1Total++
			if isActive {
				wantC1Active++
			}
			if isSoon {
				wantC1Soon++
			}
		}
		if teamID == "team-00" {
			wantLeadTotal++
			if isActive {
				wantLeadActive++
			}
			if isSoon {
				wantLeadSoon++
			}
		}
		if memberID == "member-0002" {
			wantMemberTotal++
			if isActive {
				wantMemberActive++
			}
			if isSoon {
				wantMemberSoon++
			}
		}
	}

	call := func(query string, id *ext.Identity) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/tokens"+query, nil)
		req = req.WithContext(context.WithValue(req.Context(), identityCtxKey, id))
		w := httptest.NewRecorder()
		srv.handleListTokens(w, req)
		return w
	}

	adminID := &ext.Identity{UserID: "admin-1", Username: "admin", Role: "admin"}
	opsID := &ext.Identity{UserID: "ops-1", Username: "ops", Role: "ops"}
	leadID := &ext.Identity{
		UserID:      "lead-1",
		Username:    "lead",
		Role:        "lead",
		TeamID:      "team-00",
		Memberships: []store.TeamMembership{{TeamID: "team-00", Role: "lead"}},
	}
	memberID := &ext.Identity{UserID: "member-0002", Username: "user-0002", Role: "dev", TeamID: "team-02"}

	// 1. Old full response vs new summary response (2,500 tokens)
	oldResp := call("", adminID)
	if oldResp.Code != http.StatusOK {
		t.Fatalf("old list status %d", oldResp.Code)
	}
	newResp := call("?summary=1&limit=5", adminID)
	if newResp.Code != http.StatusOK {
		t.Fatalf("summary status %d", newResp.Code)
	}
	oldBytes := len(oldResp.Body.Bytes())
	newBytes := len(newResp.Body.Bytes())
	t.Logf("2500-token payload: full=%d B, summary=%d B (reduction=%.1f%%)", oldBytes, newBytes, float64(oldBytes-newBytes)/float64(oldBytes)*100)
	if newBytes*20 >= oldBytes {
		t.Fatalf("expected >95%% payload reduction, got full=%d B summary=%d B", oldBytes, newBytes)
	}
	for _, forbidden := range []string{"tokenHash", "tokenPrefix", "permissions", "allowWrite"} {
		if strings.Contains(newResp.Body.String(), forbidden) {
			t.Fatalf("summary response leaked detail field %q", forbidden)
		}
	}

	var adminSum tokenSummaryResponse
	if err := json.Unmarshal(newResp.Body.Bytes(), &adminSum); err != nil {
		t.Fatalf("unmarshal summary: %v", err)
	}
	if !adminSum.Summary || adminSum.Total != wantTotal || adminSum.Active != wantActive || adminSum.ExpiringSoon != wantSoon {
		t.Fatalf("admin summary mismatch: got total=%d active=%d soon=%d, want %d/%d/%d",
			adminSum.Total, adminSum.Active, adminSum.ExpiringSoon, wantTotal, wantActive, wantSoon)
	}
	if len(adminSum.Spaces) != numSpaces {
		t.Fatalf("expected %d spaces in summary (no truncation), got %d", numSpaces, len(adminSum.Spaces))
	}
	if len(adminSum.ExpiringSamples) > 10 {
		t.Fatalf("expected expiringSamples capped at 10, got %d", len(adminSum.ExpiringSamples))
	}

	// 2. ops sees same global summary
	opsResp := call("?summary=true", opsID)
	var opsSum tokenSummaryResponse
	_ = json.Unmarshal(opsResp.Body.Bytes(), &opsSum)
	if opsSum.Total != wantTotal || opsSum.Active != wantActive {
		t.Fatalf("ops summary mismatch: got %d/%d want %d/%d", opsSum.Total, opsSum.Active, wantTotal, wantActive)
	}

	// 3. Cluster filter
	c1Resp := call("?summary=1&clusterId=c1", adminID)
	var c1Sum tokenSummaryResponse
	_ = json.Unmarshal(c1Resp.Body.Bytes(), &c1Sum)
	if c1Sum.Total != wantC1Total || c1Sum.Active != wantC1Active || c1Sum.ExpiringSoon != wantC1Soon {
		t.Fatalf("c1 summary mismatch: got %d/%d/%d want %d/%d/%d",
			c1Sum.Total, c1Sum.Active, c1Sum.ExpiringSoon, wantC1Total, wantC1Active, wantC1Soon)
	}

	// 4. Team lead isolation
	leadResp := call("?summary=1", leadID)
	var leadSum tokenSummaryResponse
	_ = json.Unmarshal(leadResp.Body.Bytes(), &leadSum)
	if leadSum.Total != wantLeadTotal || leadSum.Active != wantLeadActive || leadSum.ExpiringSoon != wantLeadSoon {
		t.Fatalf("lead summary mismatch: got %d/%d/%d want %d/%d/%d",
			leadSum.Total, leadSum.Active, leadSum.ExpiringSoon, wantLeadTotal, wantLeadActive, wantLeadSoon)
	}
	for _, sp := range leadSum.Spaces {
		if sp.TeamID != "team-00" {
			t.Fatalf("lead leaked other team space: %+v", sp)
		}
	}

	// 5. Ordinary member isolation (even if passing memberId=admin-1)
	memResp := call("?summary=1&memberId=admin-1", memberID)
	var memSum tokenSummaryResponse
	_ = json.Unmarshal(memResp.Body.Bytes(), &memSum)
	if memSum.Total != wantMemberTotal || memSum.Active != wantMemberActive || memSum.ExpiringSoon != wantMemberSoon {
		t.Fatalf("member summary mismatch: got %d/%d/%d want %d/%d/%d",
			memSum.Total, memSum.Active, memSum.ExpiringSoon, wantMemberTotal, wantMemberActive, wantMemberSoon)
	}
}
