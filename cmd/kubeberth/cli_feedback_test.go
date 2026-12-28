package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
)

func TestServeBannerLoopbackAndPublicURL(t *testing.T) {
	// IPv4 loopback with custom port and untrusted --public-url:
	// - Must NOT tell user to open --public-url directly or interpolate it anywhere
	// - SSH command must be standalone, rootless, free of < > redirection tokens, and pair with 127.0.0.1:18080
	lines := formatServeBannerLines(serveBannerParams{
		Version:     "v0.1.0",
		Addr:        "127.0.0.1:19080",
		PublicURL:   "https://kb.example.com;rm -rf /",
		Scheme:      "http",
		StorageDesc: "sqlite",
		EncEnabled:  true,
		NeedsSetup:  true,
	})
	out := strings.Join(lines, "\n")
	wantSSH := `ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:18080:127.0.0.1:19080 "$KB_SSH_TARGET"`
	for _, want := range []string{
		"Web UI & API: http://127.0.0.1:19080",
		"On this host, open: http://127.0.0.1:19080",
		wantSSH,
		"Then open in your local browser: http://127.0.0.1:18080",
		"announced links only",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("loopback banner missing %q:\n%s", want, out)
		}
	}
	if strings.Contains(out, "root@") {
		t.Fatalf("SSH forwarding example must not require root:\n%s", out)
	}
	if strings.Contains(out, "rm -rf") || strings.Contains(out, "kb.example.com") {
		t.Fatalf("untrusted --public-url must not be interpolated into loopback banner:\n%s", out)
	}
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "ssh ") {
			if trimmed != wantSSH {
				t.Fatalf("SSH command must be standalone on its own line without trailing notes, got: %q", trimmed)
			}
			if strings.ContainsAny(trimmed, "<>") {
				t.Fatalf("SSH command must not contain shell redirection characters: %q", trimmed)
			}
		}
	}

	// IPv6 loopback with custom port preserves [::1] brackets and matches https://127.0.0.1:18080
	v6Lines := formatServeBannerLines(serveBannerParams{
		Version:     "v0.1.0",
		Addr:        "[::1]:9443",
		Scheme:      "https",
		StorageDesc: "sqlite",
		NeedsSetup:  true,
	})
	v6Out := strings.Join(v6Lines, "\n")
	wantV6SSH := `ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:18080:[::1]:9443 "$KB_SSH_TARGET"`
	for _, want := range []string{
		"Web UI & API: https://[::1]:9443",
		"On this host, open: https://[::1]:9443",
		wantV6SSH,
		"Then open in your local browser: https://127.0.0.1:18080",
	} {
		if !strings.Contains(v6Out, want) {
			t.Fatalf("IPv6 loopback banner missing %q:\n%s", want, v6Out)
		}
	}

	// Non-loopback preserves direct open behavior
	nonLoop := strings.Join(formatServeBannerLines(serveBannerParams{
		Version:     "v0.1.0",
		Addr:        ":8080",
		PublicURL:   "https://kb.example.com",
		Scheme:      "https",
		StorageDesc: "sqlite",
		NeedsSetup:  true,
	}), "\n")
	if !strings.Contains(nonLoop, "Open https://kb.example.com in your browser") {
		t.Fatalf("non-loopback banner should preserve direct open guidance:\n%s", nonLoop)
	}
	if strings.Contains(nonLoop, "KB_SSH_TARGET") {
		t.Fatalf("non-loopback banner should not show loopback SSH tunnel:\n%s", nonLoop)
	}
}

func TestInitClusterNoCustomKubeconfigFlagAndDynamicNumbering(t *testing.T) {
	cmd := newInitClusterCmd()
	if cmd.Flags().Lookup("kubeconfig") != nil {
		t.Fatal("init-cluster must NOT expose a --kubeconfig flag")
	}
	f := cmd.Flags().Lookup("china-mirror")
	if f == nil || !strings.Contains(f.Usage, "国内镜像") {
		t.Fatalf("--china-mirror should have concise Chinese help, got: %v", f)
	}

	// Dry-run with --install-systemd and custom loopback port (NO gateway -> MUST NOT suggest nip.io; MUST NOT claim executed)
	plan := captureInitClusterDryRun(
		t,
		"--dry-run",
		"--install-systemd",
		"--addr", "127.0.0.1:19080",
		"--public-host", "203.0.113.20",
	)
	wantSSH := `ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:18080:127.0.0.1:19080 "$KB_SSH_TARGET"`
	for _, want := range []string{
		"(--dry-run enabled: no commands executed)",
		"After applying this plan, verify cluster and service status separately",
		"Gateway: skipped (optional). No gateway selected; existing cluster gateways are untouched.",
		"systemctl status kubeberth --no-pager",
		"/usr/local/bin/kubeberth doctor --kubeconfig /etc/rancher/k3s/k3s.yaml --db-dsn /var/lib/kubeberth/kubeberth.db",
		"Local console address on this host: http://127.0.0.1:19080",
		wantSSH,
		"Then open in your local browser: http://127.0.0.1:18080",
	} {
		if !strings.Contains(plan, want) {
			t.Fatalf("systemd dry-run plan missing %q:\n%s", want, plan)
		}
	}
	for _, forbidden := range []string{
		"Bootstrap steps executed",
		"Bootstrap complete!",
		"nip.io",
		"root@",
	} {
		if strings.Contains(plan, forbidden) {
			t.Fatalf("dry-run plan without gateway must not contain %q:\n%s", forbidden, plan)
		}
	}
	for _, line := range strings.Split(plan, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "ssh ") {
			if trimmed != wantSSH {
				t.Fatalf("init-cluster SSH command must be standalone on its own line, got: %q", trimmed)
			}
			if strings.ContainsAny(trimmed, "<>") {
				t.Fatalf("init-cluster SSH command must not contain < or >: %q", trimmed)
			}
		}
	}

	// Dry-run WITHOUT systemd & with untrusted --addr: must NOT interpolate raw addr, must NOT tell user to run doctor before serve
	nonSysPlan := captureInitClusterDryRun(
		t,
		"--dry-run",
		"--addr", "127.0.0.1:8080;whoami",
		"--china-mirror",
	)
	if strings.Contains(nonSysPlan, "whoami") {
		t.Fatalf("unvalidated --addr must not be interpolated into non-systemd command:\n%s", nonSysPlan)
	}
	for _, want := range []string{
		"After applying this plan",
		"Start KubeBerth manually (example): kubeberth serve --addr 127.0.0.1:8080 --kubeconfig /etc/rancher/k3s/k3s.yaml",
		"After kubeberth serve initializes its database, run: kubeberth doctor --kubeconfig /etc/rancher/k3s/k3s.yaml --db-dsn ./data/kubeberth.db",
		"提示：系统组件与镜像拉取仍需时间就绪，可通过本机 SSH 隧道访问控制台并按实际路径核验目标数据库。",
	} {
		if !strings.Contains(nonSysPlan, want) {
			t.Fatalf("non-systemd dry-run plan missing %q:\n%s", want, nonSysPlan)
		}
	}
	if strings.Contains(nonSysPlan, "Bootstrap steps executed") || strings.Contains(nonSysPlan, "nip.io") {
		t.Fatalf("non-systemd dry-run must not claim executed or suggest nip.io:\n%s", nonSysPlan)
	}

	// Verify consecutive dynamic numbering & nip.io ONLY when --with-envoy-gateway + --public-host are set
	fullPlan := captureInitClusterDryRun(
		t,
		"--dry-run",
		"--china-mirror",
		"--with-envoy-gateway",
		"--install-systemd",
		"--public-host", "203.0.113.20",
	)
	if !strings.Contains(fullPlan, "[1/6 Configure containerd China registry mirrors]") &&
		!strings.Contains(fullPlan, "[1/5 Configure containerd China registry mirrors]") {
		t.Fatalf("expected consecutive dynamic numbering starting at 1/N:\n%s", fullPlan)
	}
	if !strings.Contains(fullPlan, "203.0.113.20.nip.io") {
		t.Fatalf("expected nip.io tip when --with-envoy-gateway and --public-host are set:\n%s", fullPlan)
	}
	if strings.Contains(fullPlan, "[6. Install") {
		t.Fatalf("legacy hardcoded numbering still present:\n%s", fullPlan)
	}

	// Verify real-execution vs zero-step completion wording
	zeroExec := strings.Join(formatInitClusterCompletionLines(initClusterPostCheckParams{
		KubeconfigPath: "/etc/rancher/k3s/k3s.yaml",
		DryRun:         false,
		ExecutedSteps:  0,
	}), "\n")
	if strings.Contains(zeroExec, "Bootstrap steps executed") || !strings.Contains(zeroExec, "No bootstrap steps were required") {
		t.Fatalf("zero-step completion must not claim steps were executed:\n%s", zeroExec)
	}

	rkeLines := strings.Join(formatInitClusterCompletionLines(initClusterPostCheckParams{
		KubeconfigPath:   "/etc/rancher/rke2/rke2.yaml",
		InstallSystemd:   true,
		WithEnvoyGateway: false,
		DryRun:           false,
		ExecutedSteps:    2,
		Addr:             "[::1]:8080",
	}), "\n")
	for _, want := range []string{
		"Bootstrap steps executed.",
		"KUBECONFIG=/etc/rancher/rke2/rke2.yaml kubectl get nodes,pods -A",
		"/usr/local/bin/kubeberth doctor --kubeconfig /etc/rancher/rke2/rke2.yaml --db-dsn /var/lib/kubeberth/kubeberth.db",
		`ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:18080:[::1]:8080 "$KB_SSH_TARGET"`,
		"Then open in your local browser: http://127.0.0.1:18080",
	} {
		if !strings.Contains(rkeLines, want) {
			t.Fatalf("rke2 completion lines missing %q:\n%s", want, rkeLines)
		}
	}
}

func TestDoctorDatabaseProbeMissingValidErrorAndNoDSNLeak(t *testing.T) {
	ctx := context.Background()
	tmpDir := t.TempDir()

	// 1. Missing SQLite file -> [WARN], must NOT create file or parent dir
	missingPath := filepath.Join(tmpDir, "uncreated-dir", "kubeberth.db")
	desc, err := store.ProbeDatabase(ctx, "sqlite", missingPath)
	line := formatDoctorDBLine("sqlite", desc, err)
	if !strings.HasPrefix(line, "[WARN]") || !strings.Contains(line, "not initialized yet") {
		t.Fatalf("missing sqlite should report [WARN] not initialized, got: %s", line)
	}
	if _, statErr := os.Stat(filepath.Dir(missingPath)); !os.IsNotExist(statErr) {
		t.Fatalf("ProbeDatabase must not create missing parent directory")
	}

	// 2. Valid SQLite DB -> [ OK ]
	validPath := filepath.Join(tmpDir, "valid.db")
	repo, err := store.OpenSQLStore("sqlite", validPath)
	if err != nil {
		t.Fatalf("create fixture db: %v", err)
	}
	_ = repo.Close()
	desc, err = store.ProbeDatabase(ctx, "sqlite", validPath)
	okLine := formatDoctorDBLine("sqlite", desc, err)
	if !strings.HasPrefix(okLine, "[ OK ] Database:") {
		t.Fatalf("valid sqlite should report [ OK ], got: %s", okLine)
	}

	// 3. Corrupt SQLite file -> [FAIL]
	badPath := filepath.Join(tmpDir, "corrupt.db")
	if err := os.WriteFile(badPath, []byte("not-a-sqlite-file"), 0o600); err != nil {
		t.Fatal(err)
	}
	desc, err = store.ProbeDatabase(ctx, "sqlite", badPath)
	failLine := formatDoctorDBLine("sqlite", desc, err)
	if !strings.HasPrefix(failLine, "[FAIL]") {
		t.Fatalf("corrupt sqlite should report [FAIL], got: %s", failLine)
	}

	// 4. External postgres DSN error must NEVER leak raw DSN or password
	secretDSN := "postgres://kbuser:SuperSecretPass987@127.0.0.1:1/kbdb?sslmode=disable"
	desc, err = store.ProbeDatabase(ctx, "postgres", secretDSN)
	pgLine := formatDoctorDBLine("postgres", desc, err)
	if !strings.HasPrefix(pgLine, "[FAIL]") {
		t.Fatalf("unreachable postgres should report [FAIL], got: %s", pgLine)
	}
	if strings.Contains(pgLine, "SuperSecretPass987") || strings.Contains(pgLine, "kbuser:") {
		t.Fatalf("doctor DB line leaked raw DSN credentials: %s", pgLine)
	}
}

func TestDoctorTCPRouteVersionsAndControllerDistinction(t *testing.T) {
	// v1 TCPRoute CRD + active controller
	v1Lines := strings.Join(formatGatewayDoctorLines(k8s.GatewayAdapterStatus{
		HTTPRouteReady:  true,
		TCPRouteReady:   true,
		TCPRouteVersion: "v1",
	}, []string{"eg"}, []string{"default/eg"}), "\n")
	if !strings.Contains(v1Lines, "[ OK ] Gateway API TCPRoute v1 CRD: installed") {
		t.Fatalf("expected TCPRoute v1 CRD ok line:\n%s", v1Lines)
	}
	if !strings.Contains(v1Lines, "[ OK ] Gateway controller: active GatewayClass(es) detected (eg)") {
		t.Fatalf("expected active gateway controller ok line:\n%s", v1Lines)
	}

	// v1alpha2 TCPRoute CRD without accepted controller -> distinguishes CRD vs controller!
	v1a2Lines := strings.Join(formatGatewayDoctorLines(k8s.GatewayAdapterStatus{
		HTTPRouteReady:  true,
		TCPRouteReady:   true,
		TCPRouteVersion: "v1alpha2",
		DetectedDetail:  "no Accepted GatewayClass controller",
	}, nil, nil), "\n")
	if !strings.Contains(v1a2Lines, "[ OK ] Gateway API TCPRoute v1alpha2 CRD: installed") {
		t.Fatalf("expected TCPRoute v1alpha2 CRD ok line:\n%s", v1a2Lines)
	}
	if !strings.Contains(v1a2Lines, "[WARN] Gateway controller: no Accepted GatewayClass controller") || !strings.Contains(v1a2Lines, "CRDs alone do not route traffic") {
		t.Fatalf("expected CRD vs controller distinction warning:\n%s", v1a2Lines)
	}
}
