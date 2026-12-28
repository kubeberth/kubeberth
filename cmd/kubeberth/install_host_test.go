package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type fakeFileInfo struct {
	os.FileInfo
	mode  os.FileMode
	isDir bool
}

func (f fakeFileInfo) Mode() os.FileMode { return f.mode }
func (f fakeFileInfo) IsDir() bool       { return f.isDir }

func makeTestDeps(t *testing.T, stdout, stderr *bytes.Buffer) installHostDeps {
	t.Helper()
	tmp := t.TempDir()
	logPath := filepath.Join(tmp, "install.log")
	return installHostDeps{
		stdout:     stdout,
		stderr:     stderr,
		goos:       func() string { return "linux" },
		openTTY:    func() (io.ReadCloser, error) { return nil, errors.New("no tty") },
		geteuid:    func() int { return 0 },
		executable: func() (string, error) { return "/tmp/staged/kubeberth", nil },
		stat:       func(string) (os.FileInfo, error) { return fakeFileInfo{mode: 0o755, isDir: true}, nil },
		lstat:      func(string) (os.FileInfo, error) { return nil, os.ErrNotExist },
		mkdirAll:   func(string, os.FileMode) error { return nil },
		chmod:      func(string, os.FileMode) error { return nil },
		acquireLock: func(string) (func(), error) {
			return func() {}, nil
		},
		fileOwnerUID:   func(os.FileInfo) (uint32, bool) { return 0, true },
		unitLoadState:  func(context.Context, string) (string, error) { return "not-found", nil },
		unitIsActive:   func(context.Context, string) (string, error) { return "active", nil },
		listPorts:      func(context.Context) (map[string]bool, error) { return map[string]bool{}, nil },
		inferLocalIP:   func() string { return "10.20.30.40" },
		userHomeDir:    func() (string, error) { return "/root", nil },
		lookupSudoHome: func() string { return "" },
		runShell:       func(context.Context, string, *os.File) error { return nil },
		runCmd:         func(context.Context, string, []string, *os.File) error { return nil },
		runCmdOutput: func(context.Context, string, []string) (string, error) {
			return "[ OK ] Database: ok\n[ OK ] Kubernetes API: ok\n", nil
		},
		installBinary: func(string, string) error { return nil },
		writeFile:     func(string, []byte, os.FileMode) error { return nil },
		createLogFile: func() (*os.File, error) { return os.OpenFile(logPath, os.O_CREATE|os.O_RDWR|os.O_TRUNC, 0o600) },
		httpGet: func(context.Context, string) (int, []byte, error) {
			return 200, []byte(`{"mode":"control","initialized":false}`), nil
		},
		probeDB:          func(context.Context, string, string) (string, error) { return "sqlite ok", nil },
		checkHostCluster: func(context.Context, string) (bool, error) { return true, nil },
		sleep:            func(time.Duration) {},
		now:              time.Now,
		consoleTimeout:   100 * time.Millisecond,
		k8sTimeout:       100 * time.Millisecond,
	}
}

func TestInstallHostModeMutualExclusion(t *testing.T) {
	cases := []installHostOptions{
		{WithCluster: true, OnlyControlPlane: true},
		{WithCluster: true, KubeconfigPath: "/etc/rancher/k3s/k3s.yaml"},
		{OnlyControlPlane: true, KubeconfigPath: "/etc/rancher/k3s/k3s.yaml"},
	}
	for _, tc := range cases {
		if _, err := validateInstallModeFlags(tc); err == nil {
			t.Fatalf("expected mutual exclusion error for %+v", tc)
		}
	}
}

func TestInstallHostLinuxOnlyExecutionAndCrossPlatformDryRun(t *testing.T) {
	var out, errBuf bytes.Buffer
	deps := makeTestDeps(t, &out, &errBuf)
	deps.goos = func() string { return "darwin" }
	if err := runInstallHost(context.Background(), installHostOptions{OnlyControlPlane: true, DryRun: true}, deps); err != nil {
		t.Fatalf("dry-run must work cross-platform, got %v", err)
	}
	if err := runInstallHost(context.Background(), installHostOptions{OnlyControlPlane: true}, deps); err == nil {
		t.Fatal("expected non-linux execution error")
	}
}

func TestInstallHostDataDirAndStateDirectory(t *testing.T) {
	unit := buildSystemdUnit(installModeControlPlane, "", "http://10.0.0.2:8080")
	for _, want := range []string{"WorkingDirectory=/var/lib/kubeberth", "StateDirectory=kubeberth", "StateDirectoryMode=0700", "--only-control-plane"} {
		if !strings.Contains(unit, want) {
			t.Fatalf("missing %q in unit:\n%s", want, unit)
		}
	}

	var out, errBuf bytes.Buffer
	deps := makeTestDeps(t, &out, &errBuf)
	mkdirCalled, chmodCalled := false, false
	deps.mkdirAll = func(p string, m os.FileMode) error {
		if p == installHostDataDir && m == 0o700 {
			mkdirCalled = true
		}
		return nil
	}
	deps.chmod = func(p string, m os.FileMode) error {
		if p == installHostDataDir && m == 0o700 {
			chmodCalled = true
		}
		return nil
	}
	if err := runInstallHost(context.Background(), installHostOptions{OnlyControlPlane: true, CN: true}, deps); err != nil {
		t.Fatal(err)
	}
	if !mkdirCalled || !chmodCalled {
		t.Fatalf("expected explicit data dir creation & chmod 0700 (mkdir=%v chmod=%v)", mkdirCalled, chmodCalled)
	}
}

func TestDoctorOutputHealthyAndBindingFailure(t *testing.T) {
	if doctorOutputHealthy("[ OK ] Database: ok\n[FAIL] Kubernetes API server: refused\n") {
		t.Fatal("doctor exit 0 with [FAIL] must never be treated as healthy")
	}
	if doctorOutputHealthy("[ OK ] Database: ok\n") {
		t.Fatal("missing Kubernetes API OK line must not pass")
	}
	if !doctorOutputHealthy("[ OK ] Database: ok\n[ OK ] Kubernetes API: ok\n[WARN] metrics-server missing\n") {
		t.Fatal("expected healthy with optional WARN")
	}

	var out, errBuf bytes.Buffer
	deps := makeTestDeps(t, &out, &errBuf)
	deps.runCmdOutput = func(context.Context, string, []string) (string, error) {
		return "[ OK ] Database: ok\n[FAIL] Kubernetes API server: boom\n", nil
	}
	err := runInstallHost(context.Background(), installHostOptions{WithCluster: true}, deps)
	if err == nil || !strings.Contains(err.Error(), "Clusters") {
		t.Fatalf("expected non-zero error with manual Clusters guidance, got %v", err)
	}
}

func TestInstallHostControlPlaneSkipsK8sProbes(t *testing.T) {
	var out, errBuf bytes.Buffer
	deps := makeTestDeps(t, &out, &errBuf)
	deps.runCmdOutput = func(context.Context, string, []string) (string, error) {
		t.Fatal("control-plane only must not run doctor/kubectl K8s probes")
		return "", nil
	}
	deps.checkHostCluster = func(context.Context, string) (bool, error) {
		t.Fatal("control-plane only must not require host cluster record")
		return false, nil
	}
	if err := runInstallHost(context.Background(), installHostOptions{OnlyControlPlane: true}, deps); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "systemctl status kubeberth") {
		t.Fatalf("expected service status command in final output: %s", out.String())
	}
}

func TestInstallHostLstatPermissionErrorFailsClosed(t *testing.T) {
	var out, errBuf bytes.Buffer
	deps := makeTestDeps(t, &out, &errBuf)
	deps.lstat = func(string) (os.FileInfo, error) { return nil, errors.New("permission denied") }
	if err := checkHostConflicts(context.Background(), installModeControlPlane, deps, false); err == nil {
		t.Fatal("non-ErrNotExist lstat error must fail closed")
	}
}

func TestValidateTrustedStaticKubeconfigStrictPaths(t *testing.T) {
	for _, bad := range []string{"/etc/rancher/k3s/k 3s.yaml", "/etc/rancher/k3s/%2e.yaml", "/etc/rancher/$HOME/c.yaml", "relative.yaml", "/etc/rancher/../k3s.yaml"} {
		if hasSafeKubeconfigPathSyntax(bad) {
			t.Fatalf("expected unsafe kubeconfig path rejected: %q", bad)
		}
	}

	tmp, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	staticKC := filepath.Join(tmp, "static.yaml")
	_ = os.WriteFile(staticKC, []byte(`apiVersion: v1
kind: Config
current-context: default
clusters:
- name: default
  cluster:
    server: https://127.0.0.1:6443
contexts:
- name: default
  context:
    cluster: default
    user: default
users:
- name: default
  user:
    token: dummy
`), 0o600)

	var out, errBuf bytes.Buffer
	deps := makeTestDeps(t, &out, &errBuf)
	deps.lstat = func(p string) (os.FileInfo, error) {
		info, err := os.Lstat(p)
		if err != nil {
			return nil, err
		}
		if info.IsDir() {
			return fakeFileInfo{FileInfo: info, mode: 0o755, isDir: true}, nil
		}
		return fakeFileInfo{FileInfo: info, mode: 0o600, isDir: false}, nil
	}
	if _, err := validateTrustedStaticKubeconfig(staticKC, deps, false); err != nil {
		t.Fatalf("expected valid static kubeconfig, got %v", err)
	}

	// Symlink file must be rejected
	depsSym := deps
	depsSym.lstat = func(p string) (os.FileInfo, error) {
		if p == staticKC {
			return fakeFileInfo{mode: os.ModeSymlink | 0o777, isDir: false}, nil
		}
		return deps.lstat(p)
	}
	if _, err := validateTrustedStaticKubeconfig(staticKC, depsSym, false); err == nil {
		t.Fatal("expected symlink kubeconfig rejection")
	}
}

func TestInteractiveTTYRejectsEOFAndInvalidInput(t *testing.T) {
	for _, input := range []string{"", "maybe\n", "3\n"} {
		var out, errBuf bytes.Buffer
		deps := makeTestDeps(t, &out, &errBuf)
		deps.openTTY = func() (io.ReadCloser, error) { return io.NopCloser(strings.NewReader(input)), nil }
		if _, _, err := resolveInteractiveMode(installHostOptions{CN: true}, deps); err == nil {
			t.Fatalf("expected error for TTY input %q", input)
		}
	}
}

func TestInstallHostClusterFlowPrintsURLBeforeTimeout(t *testing.T) {
	var out, errBuf bytes.Buffer
	deps := makeTestDeps(t, &out, &errBuf)
	deps.runCmdOutput = func(_ context.Context, name string, args []string) (string, error) {
		if name == installHostBinPath {
			return "[ OK ] Database: ok\n[ OK ] Kubernetes API: ok\n", nil
		}
		return "False\n", nil
	}
	deps.k8sTimeout = 5 * time.Millisecond
	err := runInstallHost(context.Background(), installHostOptions{CN: true, WithCluster: true}, deps)
	if err == nil || !strings.Contains(err.Error(), "NodeReady=false") {
		t.Fatalf("expected timeout diagnostic, got %v", err)
	}
	if !strings.Contains(out.String(), "http://10.20.30.40:8080") {
		t.Fatalf("console URL must be printed before waiting for K3s pods: %s", out.String())
	}
}

func TestInstallHostFinalReviewContracts(t *testing.T) {
	// Cobra SilenceUsage & SilenceErrors must be enabled only on install-host.
	cmd := newInstallHostCmd()
	if !cmd.SilenceUsage || !cmd.SilenceErrors {
		t.Fatal("expected SilenceUsage and SilenceErrors on install-host command")
	}

	// Container/CNI interfaces must be skipped when inferring IP.
	for _, ifn := range []string{"docker0", "br-123456", "vethabcd", "cni0", "flannel.1", "cali123", "kube-ipvs0"} {
		if !isSkippedInterfaceName(ifn) {
			t.Fatalf("expected interface %q skipped", ifn)
		}
	}
	if isSkippedInterfaceName("eth0") || isSkippedInterfaceName("ens3") {
		t.Fatal("primary NIC must not be skipped")
	}
	if !isPrivateOrLoopbackHost("10.20.30.40") || !isPrivateOrLoopbackHost("127.0.0.1") || isPrivateOrLoopbackHost("203.0.113.10") {
		t.Fatal("unexpected private/loopback classification")
	}

	// Exact dry-run mode strings preserved.
	for _, tc := range []struct {
		opts installHostOptions
		want string
	}{
		{installHostOptions{OnlyControlPlane: true, DryRun: true, CN: true}, "mode=only-control-plane"},
		{installHostOptions{WithCluster: true, DryRun: true}, "mode=with-cluster"},
	} {
		var out, errBuf bytes.Buffer
		deps := makeTestDeps(t, &out, &errBuf)
		if err := runInstallHost(context.Background(), tc.opts, deps); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(out.String(), tc.want) {
			t.Fatalf("expected %q in dry-run output: %s", tc.want, out.String())
		}
	}

	// Chinese error when host cluster record is missing states console is reachable.
	var out, errBuf bytes.Buffer
	deps := makeTestDeps(t, &out, &errBuf)
	deps.checkHostCluster = func(context.Context, string) (bool, error) { return false, nil }
	err := runInstallHost(context.Background(), installHostOptions{CN: true, WithCluster: true}, deps)
	if err == nil || !strings.Contains(err.Error(), "控制台可用") || !strings.Contains(err.Error(), "id=host") {
		t.Fatalf("expected console-reachable + id=host error, got %v", err)
	}
}
