package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"sort"
	"time"
)

// MarketVersion owns an immutable application package and its review state.
// The caller supplies timestamps and a monotonically increasing revision.
type MarketVersion struct {
	ID            string          `json:"id"`
	TeamID        string          `json:"teamId"`
	Name          string          `json:"name"`
	Version       string          `json:"version"`
	Description   string          `json:"description"`
	Visibility    string          `json:"visibility"`
	Status        string          `json:"status"`
	SHA256        string          `json:"sha256"`
	CreatedBy     string          `json:"createdBy"`
	AuthorID      string          `json:"authorId"`
	ReviewedBy    string          `json:"reviewedBy"`
	ReviewNote    string          `json:"reviewNote"`
	SourceSpaceID string          `json:"sourceSpaceId,omitempty"`
	Revision      int             `json:"revision"`
	ArchiveSize   int             `json:"archiveSize"`
	Images        []string        `json:"images"`
	Resources     []string        `json:"resources"`
	Extension     json.RawMessage `json:"extension,omitempty"`
	ArchiveBytes  []byte          `json:"-"`
	CreatedAt     time.Time       `json:"createdAt"`
	UpdatedAt     time.Time       `json:"updatedAt"`
}

func (v *MarketVersion) clone(withArchive bool) *MarketVersion {
	cp := *v
	cp.Images = slices.Clone(v.Images)
	cp.Resources = slices.Clone(v.Resources)
	cp.Extension = slices.Clone(v.Extension)
	cp.ArchiveBytes = nil
	if withArchive {
		cp.ArchiveBytes = slices.Clone(v.ArchiveBytes)
	}
	return &cp
}

// Only the review fields can change after creation. The handler checks the
// actor and allowed transition against this same revision.
func (v *MarketVersion) updateReview(next *MarketVersion, expectedRevision int) error {
	if v.Revision != expectedRevision || next.Revision != expectedRevision+1 {
		return ErrConflict
	}
	v.Status = next.Status
	v.ReviewedBy = next.ReviewedBy
	v.ReviewNote = next.ReviewNote
	v.UpdatedAt = next.UpdatedAt
	v.Revision = next.Revision
	return nil
}

func (m *MemoryStore) CreateMarketVersion(_ context.Context, v *MarketVersion) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.marketVersions[v.ID]; ok {
		return ErrConflict
	}
	for _, other := range m.marketVersions {
		if other.TeamID == v.TeamID && other.Name == v.Name && other.Version == v.Version {
			return ErrConflict
		}
	}
	m.marketVersions[v.ID] = v.clone(true)
	return nil
}

func (m *MemoryStore) GetMarketVersion(_ context.Context, id string, withArchive bool) (*MarketVersion, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	v, ok := m.marketVersions[id]
	if !ok {
		return nil, ErrNotFound
	}
	return v.clone(withArchive), nil
}

func (m *MemoryStore) ListMarketVersions(_ context.Context) ([]*MarketVersion, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	versions := make([]*MarketVersion, 0, len(m.marketVersions))
	for _, v := range m.marketVersions {
		versions = append(versions, v.clone(false))
	}
	sort.Slice(versions, func(i, j int) bool {
		if versions[i].CreatedAt.Equal(versions[j].CreatedAt) {
			return versions[i].ID < versions[j].ID
		}
		return versions[i].CreatedAt.After(versions[j].CreatedAt)
	})
	return versions, nil
}

func (m *MemoryStore) UpdateMarketVersion(_ context.Context, v *MarketVersion, expectedRevision int) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	current, ok := m.marketVersions[v.ID]
	if !ok {
		return ErrNotFound
	}
	return current.updateReview(v, expectedRevision)
}

func (s *SQLStore) CreateMarketVersion(ctx context.Context, v *MarketVersion) error {
	payload, err := json.Marshal(v)
	if err != nil {
		return err
	}
	// Fixed-width UTC keeps database ordering identical to the in-memory store.
	created := v.CreatedAt.UTC().Format("2006-01-02T15:04:05.000000000Z")
	_, err = s.exec(ctx, `INSERT INTO kb_market_versions
		(id, team_id, name, version, revision, payload, archive_bytes, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		v.ID, v.TeamID, v.Name, v.Version, v.Revision, string(payload), v.ArchiveBytes, created)
	if isUniqueErr(err) {
		return ErrConflict
	}
	return err
}

func (s *SQLStore) GetMarketVersion(ctx context.Context, id string, withArchive bool) (*MarketVersion, error) {
	var payload []byte
	var archive []byte
	var err error
	if withArchive {
		err = s.queryRow(ctx, `SELECT payload, archive_bytes FROM kb_market_versions WHERE id=?`, id).Scan(&payload, &archive)
	} else {
		err = s.queryRow(ctx, `SELECT payload FROM kb_market_versions WHERE id=?`, id).Scan(&payload)
	}
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	var v MarketVersion
	if err := json.Unmarshal(payload, &v); err != nil {
		return nil, err
	}
	v.ArchiveBytes = archive
	return &v, nil
}

func (s *SQLStore) ListMarketVersions(ctx context.Context) ([]*MarketVersion, error) {
	rows, err := s.query(ctx, `SELECT payload FROM kb_market_versions ORDER BY created_at DESC, id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	versions := []*MarketVersion{}
	for rows.Next() {
		var payload []byte
		if err := rows.Scan(&payload); err != nil {
			return nil, err
		}
		var v MarketVersion
		if err := json.Unmarshal(payload, &v); err != nil {
			return nil, err
		}
		versions = append(versions, &v)
	}
	return versions, rows.Err()
}

func (s *SQLStore) UpdateMarketVersion(ctx context.Context, v *MarketVersion, expectedRevision int) error {
	current, err := s.GetMarketVersion(ctx, v.ID, false)
	if err != nil {
		return err
	}
	if err := current.updateReview(v, expectedRevision); err != nil {
		return err
	}
	payload, err := json.Marshal(current)
	if err != nil {
		return err
	}
	res, err := s.exec(ctx, `UPDATE kb_market_versions SET payload=?, revision=? WHERE id=? AND revision=?`,
		string(payload), current.Revision, v.ID, expectedRevision)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return ErrConflict
	}
	return nil
}

// MarketPageBinding maps a declared kubeberth.yaml UI slot onto a concrete
// Service and port inside the target space's namespace for a specific release.
type MarketPageBinding struct {
	Slot    string `json:"slot"`    // "space-tab" | "sidebar"
	Title   string `json:"title"`
	Service string `json:"service"`
	Port    int    `json:"port"`
	Path    string `json:"path"`
}

// MarketInstall tracks an installed market Helm release and its optional UI slot bindings.
type MarketInstall struct {
	ID               string              `json:"id"`
	VersionID        string              `json:"versionId,omitempty"`
	SourceID         string              `json:"sourceId,omitempty"`
	SourceName       string              `json:"sourceName,omitempty"`
	ChartName        string              `json:"chartName"`
	ChartVersion     string              `json:"chartVersion"`
	DisplayName      string              `json:"displayName"`
	SHA256           string              `json:"sha256"`
	ClusterID        string              `json:"clusterId"`
	SpaceID          string              `json:"spaceId"`
	TeamID           string              `json:"teamId"`
	Namespace        string              `json:"namespace"`
	ReleaseName      string              `json:"releaseName"`
	ValuesYAML       string              `json:"valuesYaml,omitempty"`
	Status           string              `json:"status"` // "installed" | "failed"
	Extension        json.RawMessage     `json:"extension,omitempty"`
	Pages            []MarketPageBinding `json:"pages,omitempty"`
	ExtensionEnabled bool                `json:"extensionEnabled"`
	InstalledBy      string              `json:"installedBy"`
	CreatedAt        time.Time           `json:"createdAt"`
	UpdatedAt        time.Time           `json:"updatedAt"`
}

func (inst *MarketInstall) clone() *MarketInstall {
	cp := *inst
	cp.Extension = slices.Clone(inst.Extension)
	cp.Pages = slices.Clone(inst.Pages)
	return &cp
}

func (m *MemoryStore) CreateMarketInstall(_ context.Context, inst *MarketInstall) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.marketInstalls[inst.ID]; ok {
		return ErrConflict
	}
	for _, other := range m.marketInstalls {
		if other.SpaceID == inst.SpaceID && other.ReleaseName == inst.ReleaseName {
			return ErrConflict
		}
	}
	m.marketInstalls[inst.ID] = inst.clone()
	return nil
}

func (m *MemoryStore) GetMarketInstall(_ context.Context, id string) (*MarketInstall, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	inst, ok := m.marketInstalls[id]
	if !ok {
		return nil, ErrNotFound
	}
	return inst.clone(), nil
}

func (m *MemoryStore) ListMarketInstalls(_ context.Context, spaceID string) ([]*MarketInstall, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*MarketInstall, 0, len(m.marketInstalls))
	for _, inst := range m.marketInstalls {
		if spaceID != "" && inst.SpaceID != spaceID {
			continue
		}
		out = append(out, inst.clone())
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].ID < out[j].ID
		}
		return out[i].CreatedAt.After(out[j].CreatedAt)
	})
	return out, nil
}

func (m *MemoryStore) UpdateMarketInstall(_ context.Context, inst *MarketInstall) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.marketInstalls[inst.ID]; !ok {
		return ErrNotFound
	}
	m.marketInstalls[inst.ID] = inst.clone()
	return nil
}

func (m *MemoryStore) DeleteMarketInstall(_ context.Context, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.marketInstalls[id]; !ok {
		return ErrNotFound
	}
	delete(m.marketInstalls, id)
	return nil
}

func (s *SQLStore) CreateMarketInstall(ctx context.Context, inst *MarketInstall) error {
	payload, err := json.Marshal(inst)
	if err != nil {
		return err
	}
	created := inst.CreatedAt.UTC().Format("2006-01-02T15:04:05.000000000Z")
	updated := inst.UpdatedAt.UTC().Format("2006-01-02T15:04:05.000000000Z")
	_, err = s.exec(ctx, `INSERT INTO kb_market_installs
		(id, space_id, cluster_id, release_name, payload, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)`,
		inst.ID, inst.SpaceID, inst.ClusterID, inst.ReleaseName, string(payload), created, updated)
	if isUniqueErr(err) {
		return ErrConflict
	}
	return err
}

func (s *SQLStore) GetMarketInstall(ctx context.Context, id string) (*MarketInstall, error) {
	var payload []byte
	err := s.queryRow(ctx, `SELECT payload FROM kb_market_installs WHERE id=?`, id).Scan(&payload)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	var inst MarketInstall
	if err := json.Unmarshal(payload, &inst); err != nil {
		return nil, err
	}
	return &inst, nil
}

func (s *SQLStore) ListMarketInstalls(ctx context.Context, spaceID string) ([]*MarketInstall, error) {
	var (
		rows *sql.Rows
		err  error
	)
	if spaceID != "" {
		rows, err = s.query(ctx, `SELECT payload FROM kb_market_installs WHERE space_id=? ORDER BY created_at DESC, id`, spaceID)
	} else {
		rows, err = s.query(ctx, `SELECT payload FROM kb_market_installs ORDER BY created_at DESC, id`)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*MarketInstall{}
	for rows.Next() {
		var payload []byte
		if err := rows.Scan(&payload); err != nil {
			return nil, err
		}
		var inst MarketInstall
		if err := json.Unmarshal(payload, &inst); err != nil {
			return nil, err
		}
		out = append(out, &inst)
	}
	return out, rows.Err()
}

func (s *SQLStore) UpdateMarketInstall(ctx context.Context, inst *MarketInstall) error {
	payload, err := json.Marshal(inst)
	if err != nil {
		return err
	}
	updated := inst.UpdatedAt.UTC().Format("2006-01-02T15:04:05.000000000Z")
	res, err := s.exec(ctx, `UPDATE kb_market_installs SET payload=?, updated_at=? WHERE id=?`,
		string(payload), updated, inst.ID)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return ErrNotFound
	}
	return nil
}

func (s *SQLStore) DeleteMarketInstall(ctx context.Context, id string) error {
	res, err := s.exec(ctx, `DELETE FROM kb_market_installs WHERE id=?`, id)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return ErrNotFound
	}
	return nil
}
