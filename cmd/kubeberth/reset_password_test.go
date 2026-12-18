package main

import (
	"bytes"
	"context"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/store"
	"golang.org/x/crypto/bcrypt"
)

func TestResetPasswordInputRejectedBeforeOpeningDatabase(t *testing.T) {
	for _, tc := range []struct {
		name  string
		args  []string
		input string
	}{
		{"missing input method", nil, ""},
		{"conflicting methods", []string{"--password-stdin", "--password="}, ""},
		{"empty stdin", []string{"--password-stdin"}, ""},
		{"blank stdin", []string{"--password-stdin"}, "       \n"},
		{"newline stdin", []string{"--password-stdin"}, "\n"},
		{"empty old flag", []string{"--password="}, ""},
		{"oversized stdin", []string{"--password-stdin"}, strings.Repeat("x", 4097)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cmd := newResetPasswordCmd()
			cmd.SetArgs(append([]string{"--db-driver", "unsupported"}, tc.args...))
			cmd.SetIn(strings.NewReader(tc.input))
			cmd.SetOut(&bytes.Buffer{})
			cmd.SetErr(&bytes.Buffer{})
			err := cmd.Execute()
			if err == nil || !strings.Contains(err.Error(), "password") {
				t.Fatal("invalid password input was not rejected before database access")
			}
		})
	}
}

func TestResetPasswordRevokesOnlyTargetSessions(t *testing.T) {
	for _, method := range []string{"stdin", "legacy-flag"} {
		t.Run(method, func(t *testing.T) {
			ctx := context.Background()
			path := filepath.Join(t.TempDir(), "isolated.db")
			repo, err := store.OpenSQLStore("sqlite", path)
			if err != nil {
				t.Fatal("could not create isolated store")
			}
			defer repo.Close()
			original := ext.RandomHex(12)
			replacement := ext.RandomHex(12)
			hash, err := ext.HashPassword(original)
			if err != nil {
				t.Fatal("could not initialize password")
			}
			target := &store.Member{ID: "target", Username: "target", Role: "admin", CanLogin: true, PasswordHash: hash}
			other := &store.Member{ID: "other", Username: "other", Role: "admin", CanLogin: true, PasswordHash: hash}
			for _, m := range []*store.Member{target, other} {
				if err := repo.CreateMember(ctx, m); err != nil {
					t.Fatal("could not initialize member")
				}
			}
			targetSession := ext.HashToken(ext.RandomHex(12))
			otherSession := ext.HashToken(ext.RandomHex(12))
			if err := repo.CreateSession(ctx, targetSession, target.ID, time.Now().Add(time.Hour)); err != nil {
				t.Fatal("could not initialize target session")
			}
			if err := repo.CreateSession(ctx, otherSession, other.ID, time.Now().Add(time.Hour)); err != nil {
				t.Fatal("could not initialize other session")
			}
			cmd := newResetPasswordCmd()
			args := []string{"--db-driver", "sqlite", "--db-dsn", path, "--username", target.Username}
			if method == "stdin" {
				args = append(args, "--password-stdin")
				cmd.SetIn(strings.NewReader(replacement + "\r\n"))
			} else {
				args = append(args, "--password", replacement)
			}
			cmd.SetArgs(args)
			var output bytes.Buffer
			cmd.SetOut(&output)
			cmd.SetErr(&output)
			if err := cmd.Execute(); err != nil {
				t.Fatal("password reset failed")
			}
			updated, err := repo.GetMemberByUsername(ctx, target.Username)
			if err != nil || bcrypt.CompareHashAndPassword([]byte(updated.PasswordHash), []byte(replacement)) != nil {
				t.Fatal("target password not updated")
			}
			if _, err := repo.GetMemberBySessionHash(ctx, targetSession); err == nil {
				t.Fatal("target session survived password reset")
			}
			unchanged, err := repo.GetMemberBySessionHash(ctx, otherSession)
			if err != nil || unchanged.PasswordHash != hash {
				t.Fatal("other user or session changed")
			}
			if strings.Contains(output.String(), replacement) || strings.Contains(output.String(), hash) {
				t.Fatal("password or hash leaked in command output")
			}
		})
	}
}
