package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"
)

// GrantMemberActive checks the current membership on every authenticated
// entry point. Console login eligibility is independent of a tool grant.
func GrantMemberActive(ctx context.Context, repo Repository, token *KubeconfigToken) bool {
	if token == nil || token.MemberID == "" {
		return false
	}
	member, err := repo.GetMemberByID(ctx, token.MemberID)
	return err == nil && member != nil && member.ID == token.MemberID && !member.Disabled &&
		(member.Role == "admin" || member.Role == "ops" || member.HasTeam(token.TeamID)) &&
		(token.Username == "" || member.Username == token.Username)
}

// The grant identity and permissions must stay the same across rotation.
// Only the credential, display name, expiry and use timestamps may change.
func sameGrant(a, b *KubeconfigToken) bool {
	return a != nil && b != nil && a.MemberID == b.MemberID && a.MemberID != "" &&
		a.SpaceID == b.SpaceID && a.Namespace == b.Namespace && a.ClusterID == b.ClusterID &&
		a.TeamID == b.TeamID && a.Permissions == b.Permissions
}

func validReplacement(old, next *KubeconfigToken) bool {
	return sameGrant(old, next) && !old.Revoked && !next.Revoked && old.ID != "" && next.ID != "" &&
		old.ID != next.ID && next.TokenHash != "" && old.TokenHash != next.TokenHash && !next.ExpiredAt(time.Now())
}

func (m *MemoryStore) ReplaceKubeconfigToken(_ context.Context, old, next *KubeconfigToken) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !validReplacement(old, next) {
		return ErrConflict
	}
	current, ok := m.tokens[old.ID]
	if !ok {
		return ErrNotFound
	}
	if current.Revoked || !sameGrant(old, current) || current.TokenHash != old.TokenHash {
		return ErrConflict
	}
	if _, ok := m.tokens[next.ID]; ok {
		return ErrConflict
	}
	for _, row := range m.tokens {
		if row.TokenHash == next.TokenHash {
			return ErrConflict
		}
	}
	next.CreatedAt = time.Now().UTC()
	fresh := *next
	m.tokens[next.ID] = &fresh
	current.Revoked = true
	return nil
}

// A last-used timestamp and a revocation can be written by different
// processes. Compare the payload actually read, including legacy fields.
// Re-read on contention so a delayed write never reinstates old permissions.
func (s *SQLStore) grantSnapshot(ctx context.Context, id string) (*KubeconfigToken, string, error) {
	var raw, hash string
	if err := s.queryRow(ctx, `SELECT payload, token_hash FROM kb_tokens WHERE id=?`, id).Scan(&raw, &hash); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, "", ErrNotFound
		}
		return nil, "", err
	}
	var token KubeconfigToken
	if json.Unmarshal([]byte(raw), &token) != nil || token.ID != id {
		return nil, "", errors.New("invalid grant record")
	}
	token.TokenHash = hash
	return &token, raw, nil
}

const grantCAS = `UPDATE kb_tokens SET payload=? WHERE id=? AND payload=?`

func (s *SQLStore) updateGrant(ctx context.Context, id string, mutate func(*KubeconfigToken) error) error {
	for attempt := 0; attempt < 8; attempt++ {
		token, raw, err := s.grantSnapshot(ctx, id)
		if err != nil {
			return err
		}
		if err = mutate(token); err != nil {
			return err
		}
		value := mustJSON(token)
		if value == raw {
			return nil
		}
		result, err := s.exec(ctx, grantCAS, value, id, raw)
		if err != nil {
			return err
		}
		changed, err := result.RowsAffected()
		if err != nil {
			return err
		}
		if changed == 1 {
			return nil
		}
	}
	return ErrConflict
}

// None of the replacement's credentials can be used unless the old grant
// was revoked in this same transaction. Do not hold a DB lock during RBAC I/O.
func (s *SQLStore) ReplaceKubeconfigToken(ctx context.Context, old, next *KubeconfigToken) error {
	if !validReplacement(old, next) {
		return ErrConflict
	}
	for attempt := 0; attempt < 8; attempt++ {
		current, raw, err := s.grantSnapshot(ctx, old.ID)
		if err != nil {
			return err
		}
		if current.Revoked || !sameGrant(current, old) || current.TokenHash != old.TokenHash {
			return ErrConflict
		}
		current.Revoked = true
		tx, err := s.db.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		result, err := tx.ExecContext(ctx, s.rebind(grantCAS), mustJSON(current), current.ID, raw)
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		count, err := result.RowsAffected()
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		if count != 1 {
			_ = tx.Rollback()
			continue
		}
		next.CreatedAt = time.Now().UTC()
		_, err = tx.ExecContext(ctx, s.rebind(insertGrant), next.ID, next.TokenHash, next.MemberID, next.SpaceID, mustJSON(next), next.CreatedAt.Format(time.RFC3339Nano))
		if err != nil {
			_ = tx.Rollback()
			if isUniqueErr(err) {
				return ErrConflict
			}
			return err
		}
		return tx.Commit()
	}
	return ErrConflict
}
