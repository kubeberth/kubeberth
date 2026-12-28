package main

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"syscall"
	"time"

	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
	"github.com/spf13/cobra"
	"k8s.io/client-go/tools/clientcmd"
)

type installHostMode string

const (
	installModeUnset        installHostMode = ""
	installModeCluster      installHostMode = "with-cluster"
	installModeControlPlane installHostMode = "only-control-plane"
	installModeKubeconfig   installHostMode = "kubeconfig"

	installHostBinPath     = "/usr/local/bin/kubeberth"
	installHostDataDir     = "/var/lib/kubeberth"
	installHostDBPath      = "/var/lib/kubeberth/kubeberth.db"
	installHostUnitPath    = "/etc/systemd/system/kubeberth.service"
	installHostLockDir     = "/run/kubeberth-install-host.lock"
	installHostListenAddr  = "0.0.0.0:8080"
	installHostPort        = "8080"
	installHostK3sKubeconf = "/etc/rancher/k3s/k3s.yaml"
)

type installHostOptions struct {
	CN               bool
	WithCluster      bool
	OnlyControlPlane bool
	KubeconfigPath   string
	PublicHost       string
	DryRun           bool
}

type detectedKubeconfig struct {
	Path       string
	Context    string
	Trusted    bool
	TrustIssue string
}

type installHostDeps struct {
	stdout           io.Writer
	stderr           io.Writer
	goos             func() string
	openTTY          func() (io.ReadCloser, error)
	geteuid          func() int
	executable       func() (string, error)
	stat             func(string) (os.FileInfo, error)
	lstat            func(string) (os.FileInfo, error)
	mkdirAll         func(string, os.FileMode) error
	chmod            func(string, os.FileMode) error
	acquireLock      func(string) (func(), error)
	fileOwnerUID     func(os.FileInfo) (uint32, bool)
	unitLoadState    func(ctx context.Context, unit string) (string, error)
	unitIsActive     func(ctx context.Context, unit string) (string, error)
	listPorts        func(ctx context.Context) (map[string]bool, error)
	inferLocalIP     func() string
	userHomeDir      func() (string, error)
	lookupSudoHome   func() string
	runShell         func(ctx context.Context, script string, logFile *os.File) error
	runCmd           func(ctx context.Context, name string, args []string, logFile *os.File) error
	runCmdOutput     func(ctx context.Context, name string, args []string) (string, error)
	installBinary    func(src, dst string) error
	writeFile        func(path string, data []byte, perm os.FileMode) error
	createLogFile    func() (*os.File, error)
	httpGet          func(ctx context.Context, url string) (int, []byte, error)
	probeDB          func(ctx context.Context, driver, dsn string) (string, error)
	checkHostCluster func(ctx context.Context, dsn string) (bool, error)
	sleep            func(time.Duration)
	now              func() time.Time
	consoleTimeout   time.Duration
	k8sTimeout       time.Duration
}

func defaultInstallHostDeps(cmd *cobra.Command) installHostDeps {
	return installHostDeps{
		stdout: cmd.OutOrStdout(),
		stderr: cmd.ErrOrStderr(),
		goos:   func() string { return runtime.GOOS },
		openTTY: func() (io.ReadCloser, error) {
			return os.Open("/dev/tty")
		},
		geteuid:    os.Geteuid,
		executable: os.Executable,
		stat:       os.Stat,
		lstat:      os.Lstat,
		mkdirAll:   os.MkdirAll,
		chmod:      os.Chmod,
		acquireLock: func(path string) (func(), error) {
			if err := os.Mkdir(path, 0o700); err != nil {
				return nil, err
			}
			return func() { _ = os.Remove(path) }, nil
		},
		fileOwnerUID: func(info os.FileInfo) (uint32, bool) {
			st, ok := info.Sys().(*syscall.Stat_t)
			if !ok {
				return 0, false
			}
			return st.Uid, true
		},
		unitLoadState: func(ctx context.Context, unit string) (string, error) {
			out, err := exec.CommandContext(ctx, "systemctl", "show", "-p", "LoadState", "--value", unit).Output()
			val := strings.TrimSpace(string(out))
			if val == "not-found" {
				return "not-found", nil
			}
			if err != nil {
				return "", err
			}
			if val == "" {
				return "", errors.New("empty systemctl LoadState output")
			}
			return val, nil
		},
		unitIsActive: func(ctx context.Context, unit string) (string, error) {
			out, err := exec.CommandContext(ctx, "systemctl", "is-active", unit).Output()
			if err != nil && len(out) == 0 {
				return "", err
			}
			return strings.TrimSpace(string(out)), nil
		},
		listPorts: func(ctx context.Context) (map[string]bool, error) {
			out, err := exec.CommandContext(ctx, "ss", "-lnt").Output()
			if err != nil {
				return nil, err
			}
			return parseListeningPorts(string(out)), nil
		},
		inferLocalIP: defaultInferNonLoopbackIPv4,
		userHomeDir:  os.UserHomeDir,
		lookupSudoHome: func() string {
			u := strings.TrimSpace(os.Getenv("SUDO_USER"))
			if u == "" || u == "root" {
				return ""
			}
			return filepath.Join("/home", u)
		},
		runShell: func(ctx context.Context, script string, logFile *os.File) error {
			c := exec.CommandContext(ctx, "sh", "-eu", "-c", script)
			c.Stdout = logFile
			c.Stderr = logFile
			return c.Run()
		},
		runCmd: func(ctx context.Context, name string, args []string, logFile *os.File) error {
			c := exec.CommandContext(ctx, name, args...)
			c.Stdout = logFile
			c.Stderr = logFile
			return c.Run()
		},
		runCmdOutput: func(ctx context.Context, name string, args []string) (string, error) {
			out, err := exec.CommandContext(ctx, name, args...).CombinedOutput()
			return string(out), err
		},
		installBinary: atomicInstallBinary,
		writeFile:     os.WriteFile,
		createLogFile: func() (*os.File, error) {
			f, err := os.CreateTemp("/var/log", "kubeberth-install-host-*.log")
			if err != nil {
				return nil, err
			}
			_ = f.Chmod(0o600)
			return f, nil
		},
		httpGet: func(ctx context.Context, urlStr string) (int, []byte, error) {
			tr := &http.Transport{Proxy: nil}
			client := &http.Client{Transport: tr, Timeout: 3 * time.Second}
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, urlStr, nil)
			if err != nil {
				return 0, nil, err
			}
			resp, err := client.Do(req)
			if err != nil {
				return 0, nil, err
			}
			defer resp.Body.Close()
			body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<16))
			return resp.StatusCode, body, err
		},
		probeDB:          store.ProbeDatabase,
		checkHostCluster: checkHostClusterRecordReadOnly,
		sleep:            time.Sleep,
		now:              time.Now,
		consoleTimeout:   90 * time.Second,
		k8sTimeout:       5 * time.Minute,
	}
}

func checkHostClusterRecordReadOnly(ctx context.Context, dsn string) (bool, error) {
	uri := "file:" + dsn + "?mode=ro&_query_only=1"
	db, err := sql.Open("sqlite", uri)
	if err != nil {
		return false, err
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	var count int
	if err := db.QueryRowContext(ctx, "SELECT COUNT(*) FROM kb_clusters WHERE id = 'host'").Scan(&count); err != nil {
		return false, err
	}
	return count > 0, nil
}

func newInstallHostCmd() *cobra.Command {
	var opts installHostOptions
	cmd := &cobra.Command{
		Use:           "install-host",
		Short:         "Install kubeberth binary and systemd service on a Linux host (called after checksum verification)",
		Args:          cobra.NoArgs,
		SilenceUsage:  true,
		SilenceErrors: true,
		RunE: func(cmd *cobra.Command, _ []string) error {
			return runInstallHost(cmd.Context(), opts, defaultInstallHostDeps(cmd))
		},
	}
	cmd.Flags().BoolVar(&opts.CN, "cn", false, "Use Chinese-only output and China K3s mirror when installing a cluster")
	cmd.Flags().BoolVar(&opts.WithCluster, "with-cluster", false, "Install a fresh single-node K3s cluster (no gateway)")
	cmd.Flags().BoolVar(&opts.OnlyControlPlane, "only-control-plane", false, "Install control plane only without attaching a cluster")
	cmd.Flags().StringVar(&opts.KubeconfigPath, "kubeconfig", "", "Attach an existing root-managed static kubeconfig (no cluster writes)")
	cmd.Flags().StringVar(&opts.PublicHost, "public-host", "", "Override inferred non-loopback host/IP for --public-url")
	cmd.Flags().BoolVar(&opts.DryRun, "dry-run", false, "Preview the installation plan without writing files or making network calls")
	return cmd
}

func tr(cn bool, zh, en string) string {
	if cn {
		return zh
	}
	return en
}

var rfc1123HostRe = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$`)

func validatePublicHost(raw string, cn bool) (string, error) {
	h := strings.TrimSpace(raw)
	if h == "" {
		return "", errors.New(tr(cn, "public-host 不能为空", "public-host must not be empty"))
	}
	if strings.ContainsAny(h, " \t\r\n/?#@;\"'`$()<>\\") || strings.HasPrefix(h, "-") {
		return "", errors.New(tr(cn, "public-host 仅允许主机名或 IP 地址（不含协议、端口或路径）", "public-host must be a hostname or IP only (no scheme, port, or path)"))
	}
	if ip := net.ParseIP(h); ip != nil {
		if ip.IsUnspecified() {
			return "", errors.New(tr(cn, "public-host 不能是未指定地址", "public-host cannot be an unspecified IP address"))
		}
		return ip.String(), nil
	}
	if len(h) > 253 || !rfc1123HostRe.MatchString(h) {
		return "", errors.New(tr(cn, "public-host 格式无效", "invalid public-host format"))
	}
	return h, nil
}

func buildPublicURL(host string) string {
	return "http://" + net.JoinHostPort(host, installHostPort)
}

func isSkippedInterfaceName(name string) bool {
	n := strings.ToLower(name)
	for _, prefix := range []string{"docker", "br-", "veth", "cni", "flannel", "cali", "kube", "virbr", "tunl", "cilium", "podman"} {
		if strings.HasPrefix(n, prefix) {
			return true
		}
	}
	return false
}

func isPrivateOrLoopbackHost(host string) bool {
	ip := net.ParseIP(strings.TrimSpace(host))
	if ip == nil {
		return false
	}
	return ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast()
}

func defaultInferNonLoopbackIPv4() string {
	ifaces, err := net.Interfaces()
	if err != nil {
		return ""
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		if isSkippedInterfaceName(iface.Name) {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			ipNet, ok := a.(*net.IPNet)
			if !ok || ipNet.IP == nil {
				continue
			}
			ip := ipNet.IP.To4()
			if ip == nil || ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsUnspecified() {
				continue
			}
			return ip.String()
		}
	}
	return ""
}

func parseListeningPorts(ssOutput string) map[string]bool {
	ports := map[string]bool{}
	for _, line := range strings.Split(ssOutput, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 4 {
			continue
		}
		local := fields[3]
		if idx := strings.LastIndex(local, ":"); idx >= 0 && idx+1 < len(local) {
			ports[local[idx+1:]] = true
		}
	}
	return ports
}

func atomicInstallBinary(src, dst string) error {
	dir := filepath.Dir(dst)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	tmp, err := os.CreateTemp(dir, ".kubeberth.install.*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if _, err := io.Copy(tmp, in); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(0o755); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, dst); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func validateInstallModeFlags(opts installHostOptions) (installHostMode, error) {
	count := 0
	mode := installModeUnset
	if opts.WithCluster {
		count++
		mode = installModeCluster
	}
	if opts.OnlyControlPlane {
		count++
		mode = installModeControlPlane
	}
	if strings.TrimSpace(opts.KubeconfigPath) != "" {
		count++
		mode = installModeKubeconfig
	}
	if count > 1 {
		return "", errors.New(tr(opts.CN,
			"--with-cluster、--only-control-plane 与 --kubeconfig 互斥，请只选其一",
			"--with-cluster, --only-control-plane, and --kubeconfig are mutually exclusive",
		))
	}
	return mode, nil
}

func hasSafeKubeconfigPathSyntax(path string) bool {
	if path == "" || !filepath.IsAbs(path) {
		return false
	}
	if filepath.Clean(path) != path {
		return false
	}
	for _, r := range path {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return !strings.ContainsAny(path, " \t\r\n%$;`'\"()<>\\|&*?")
}

func validateTrustedStaticKubeconfig(path string, deps installHostDeps, cn bool) (detectedKubeconfig, error) {
	det := detectedKubeconfig{Path: path}
	if !hasSafeKubeconfigPathSyntax(path) {
		det.TrustIssue = tr(cn, "kubeconfig 路径必须为安全的规范绝对路径（不含空格、%、$、控制符）", "kubeconfig path must be a safe clean absolute path (no spaces, %, $, or control chars)")
		return det, errors.New(det.TrustIssue)
	}

	// Reject symlinks and non-root or group/world-writable ancestors across the entire path.
	cur := filepath.Dir(path)
	for {
		ai, err := deps.lstat(cur)
		if err != nil {
			det.TrustIssue = tr(cn, "无法检查 kubeconfig 祖先目录权限", "cannot inspect kubeconfig ancestor directory")
			return det, errors.New(det.TrustIssue)
		}
		if ai.Mode()&os.ModeSymlink != 0 {
			det.TrustIssue = tr(cn, "拒绝通过软链目录加载 kubeconfig", "refusing to load kubeconfig through a symlink directory")
			return det, errors.New(det.TrustIssue)
		}
		if !ai.IsDir() {
			det.TrustIssue = tr(cn, "kubeconfig 祖先路径不是目录", "kubeconfig ancestor path is not a directory")
			return det, errors.New(det.TrustIssue)
		}
		aUID, aOK := deps.fileOwnerUID(ai)
		if !aOK || aUID != 0 || ai.Mode().Perm()&0o022 != 0 {
			det.TrustIssue = tr(cn, "kubeconfig 祖先目录非 root 或可写，拒绝以 root 加载", "kubeconfig ancestor directory is not root-owned or is writable; refusing to load as root")
			return det, errors.New(det.TrustIssue)
		}
		next := filepath.Dir(cur)
		if next == cur {
			break
		}
		cur = next
	}

	info, err := deps.lstat(path)
	if err != nil {
		det.TrustIssue = tr(cn, "无法访问 kubeconfig 文件", "cannot access kubeconfig file")
		return det, errors.New(det.TrustIssue)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		det.TrustIssue = tr(cn, "拒绝加载软链 kubeconfig 文件", "refusing to load symlink kubeconfig file")
		return det, errors.New(det.TrustIssue)
	}
	if !info.Mode().IsRegular() {
		det.TrustIssue = tr(cn, "kubeconfig 不是普通文件", "kubeconfig is not a regular file")
		return det, errors.New(det.TrustIssue)
	}
	uid, ok := deps.fileOwnerUID(info)
	if !ok || uid != 0 {
		det.TrustIssue = tr(cn, "仅信任 root 拥有的 kubeconfig，请改用 --only-control-plane", "only root-owned kubeconfig is trusted; use --only-control-plane instead")
		return det, errors.New(det.TrustIssue)
	}
	if info.Mode().Perm()&0o022 != 0 {
		det.TrustIssue = tr(cn, "kubeconfig 对组或其他用户可写，拒绝以 root 加载", "kubeconfig is group/world-writable; refusing to load as root")
		return det, errors.New(det.TrustIssue)
	}

	cfg, err := clientcmd.LoadFromFile(path)
	if err != nil {
		det.TrustIssue = tr(cn, "无法静态解析 kubeconfig 内容", "failed to parse static kubeconfig")
		return det, errors.New(det.TrustIssue)
	}
	if strings.TrimSpace(cfg.CurrentContext) == "" {
		det.TrustIssue = tr(cn, "kubeconfig 缺少 current-context", "kubeconfig is missing current-context")
		return det, errors.New(det.TrustIssue)
	}
	ctxObj, ok := cfg.Contexts[cfg.CurrentContext]
	if !ok || ctxObj == nil {
		det.TrustIssue = tr(cn, "kubeconfig current-context 无效", "kubeconfig current-context is invalid")
		return det, errors.New(det.TrustIssue)
	}
	clObj, ok := cfg.Clusters[ctxObj.Cluster]
	if !ok || clObj == nil || strings.TrimSpace(clObj.Server) == "" {
		det.TrustIssue = tr(cn, "kubeconfig 缺少有效 API server 地址", "kubeconfig is missing a valid API server URL")
		return det, errors.New(det.TrustIssue)
	}
	parsed, err := url.Parse(clObj.Server)
	if err != nil || (parsed.Scheme != "https" && parsed.Scheme != "http") || parsed.Host == "" || parsed.User != nil {
		det.TrustIssue = tr(cn, "kubeconfig API server URL 无效", "kubeconfig API server URL is invalid")
		return det, errors.New(det.TrustIssue)
	}
	for _, ai := range cfg.AuthInfos {
		if ai == nil {
			continue
		}
		if ai.Exec != nil || ai.AuthProvider != nil {
			det.TrustIssue = tr(cn, "kubeconfig 含 exec/auth-provider 插件，拒绝以 root 执行，请改用 --only-control-plane", "kubeconfig uses exec/auth-provider plugin; refusing to execute as root, use --only-control-plane instead")
			return det, errors.New(det.TrustIssue)
		}
	}
	det.Context = cfg.CurrentContext
	det.Trusted = true
	return det, nil
}

func discoverKubeconfigs(deps installHostDeps, cn bool) []detectedKubeconfig {
	candidates := []string{
		"/etc/rancher/rke2/rke2.yaml",
		"/etc/rancher/k3s/k3s.yaml",
		"/etc/kubernetes/admin.conf",
	}
	if sh := deps.lookupSudoHome(); sh != "" {
		candidates = append(candidates, filepath.Join(sh, ".kube", "config"))
	} else if h, err := deps.userHomeDir(); err == nil && h != "" {
		candidates = append(candidates, filepath.Join(h, ".kube", "config"))
	}
	seen := map[string]bool{}
	var out []detectedKubeconfig
	for _, p := range candidates {
		if seen[p] {
			continue
		}
		seen[p] = true
		if _, err := deps.lstat(p); err != nil {
			continue
		}
		det, _ := validateTrustedStaticKubeconfig(p, deps, cn)
		out = append(out, det)
	}
	return out
}

func resolveInteractiveMode(opts installHostOptions, deps installHostDeps) (installHostMode, string, error) {
	cn := opts.CN
	tty, err := deps.openTTY()
	if err != nil {
		return "", "", errors.New(tr(cn,
			"当前为非交互终端，请显式指定 --with-cluster、--only-control-plane 或 --kubeconfig",
			"non-interactive terminal; specify --with-cluster, --only-control-plane, or --kubeconfig explicitly",
		))
	}
	defer tty.Close()
	reader := bufio.NewReader(tty)
	detected := discoverKubeconfigs(deps, cn)

	if len(detected) > 0 {
		fmt.Fprintln(deps.stdout, tr(cn, "检测到以下 kubeconfig：", "Detected kubeconfig files:"))
		var firstTrusted string
		for _, d := range detected {
			status := tr(cn, "可信静态配置", "trusted static")
			if !d.Trusted {
				status = tr(cn, "不可信: ", "untrusted: ") + d.TrustIssue
			} else if firstTrusted == "" {
				firstTrusted = d.Path
			}
			ctxLabel := tr(cn, "上下文", "context")
			fmt.Fprintf(deps.stdout, "  - %s (%s=%s, %s)\n", d.Path, ctxLabel, d.Context, status)
		}
		if firstTrusted != "" {
			fmt.Fprintf(deps.stdout, tr(cn,
				"确认仅接入 %s（不修改集群）？输入 y/yes 接入，n/no 改为仅安装平台: ",
				"Attach %s (read-only, no cluster changes)? Enter y/yes to attach or n/no for control-plane only: ",
			), firstTrusted)
			line, rerr := reader.ReadString('\n')
			if rerr != nil && strings.TrimSpace(line) == "" {
				return "", "", errors.New(tr(cn, "未读取到确认输入，已取消安装", "no confirmation input received; installation cancelled"))
			}
			switch strings.ToLower(strings.TrimSpace(line)) {
			case "y", "yes":
				return installModeKubeconfig, firstTrusted, nil
			case "n", "no":
				return installModeControlPlane, "", nil
			default:
				return "", "", errors.New(tr(cn, "输入无效（仅接受 y/yes/n/no），已取消安装", "invalid input (expected y/yes/n/no); installation cancelled"))
			}
		}
		fmt.Fprintln(deps.stdout, tr(cn,
			"未发现可由 root 安全加载的静态 kubeconfig，请改用 --only-control-plane 显式安装。",
			"No root-trusted static kubeconfig found; rerun with --only-control-plane.",
		))
		return "", "", errors.New(tr(cn, "存在不可信 kubeconfig，拒绝自动选择", "untrusted kubeconfig detected; refusing automatic fallback"))
	}

	fmt.Fprintln(deps.stdout, tr(cn,
		"未检测到现有集群配置，请选择安装模式：",
		"No existing cluster config detected. Select install mode:",
	))
	fmt.Fprintln(deps.stdout, tr(cn,
		"  1) 全新安装单机 K3s 与平台（不装网关）",
		"  1) Fresh single-node K3s + platform (no gateway)",
	))
	fmt.Fprintln(deps.stdout, tr(cn,
		"  2) 仅安装平台控制面",
		"  2) Control plane only",
	))
	fmt.Fprint(deps.stdout, tr(cn, "请输入 1 或 2: ", "Enter 1 or 2: "))
	line, rerr := reader.ReadString('\n')
	if rerr != nil && strings.TrimSpace(line) == "" {
		return "", "", errors.New(tr(cn, "未读取到选择输入，已取消安装", "no selection input received; installation cancelled"))
	}
	switch strings.TrimSpace(line) {
	case "1":
		return installModeCluster, "", nil
	case "2":
		return installModeControlPlane, "", nil
	default:
		return "", "", errors.New(tr(cn, "无效选择（仅接受 1 或 2），已取消安装", "invalid choice (expected 1 or 2); installation cancelled"))
	}
}

func pathMustNotExist(path string, deps installHostDeps, cn bool, labelZh, labelEn string) error {
	_, err := deps.lstat(path)
	if err == nil {
		return fmt.Errorf(tr(cn, "检测到%s %s，拒绝覆盖", "existing %s detected at %s; refusing to overwrite"), tr(cn, labelZh, labelEn), path)
	}
	if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf(tr(cn, "无法检查%s %s，保守中止", "cannot inspect %s at %s; aborting"), tr(cn, labelZh, labelEn), path)
	}
	return nil
}

func checkHostConflicts(ctx context.Context, mode installHostMode, deps installHostDeps, cn bool) error {
	for _, p := range []string{installHostBinPath, installHostDataDir, installHostUnitPath} {
		if err := pathMustNotExist(p, deps, cn, "已有平台路径", "platform path"); err != nil {
			return err
		}
	}
	if ls, err := deps.unitLoadState(ctx, "kubeberth.service"); err != nil {
		return errors.New(tr(cn, "无法检查 systemd 服务 kubeberth.service 状态", "cannot inspect systemd unit kubeberth.service"))
	} else if ls != "" && ls != "not-found" {
		return fmt.Errorf(tr(cn, "检测到既有 systemd 服务 kubeberth.service（LoadState=%s），拒绝覆盖", "existing systemd unit kubeberth.service detected (LoadState=%s); refusing to overwrite"), ls)
	}

	ports, err := deps.listPorts(ctx)
	if err != nil {
		return errors.New(tr(cn, "无法检查端口占用状态（ss 失败），中止安装", "cannot inspect listening ports via ss; aborting"))
	}
	requiredPorts := []string{installHostPort}
	if mode == installModeCluster {
		requiredPorts = append(requiredPorts, "6443", "10250")
		for _, p := range []string{
			"/etc/rancher", "/etc/rancher/k3s/k3s.yaml", "/etc/rancher/rke2/rke2.yaml",
			"/var/lib/rancher/k3s", "/var/lib/rancher/rke2", "/etc/kubernetes",
			"/var/lib/kubelet", "/root/.kube/config",
		} {
			if err := pathMustNotExist(p, deps, cn, "已有集群/残留路径", "cluster path"); err != nil {
				return err
			}
		}
		for _, u := range []string{"k3s.service", "k3s-agent.service", "rke2-server.service", "rke2-agent.service", "kubelet.service"} {
			ls, err := deps.unitLoadState(ctx, u)
			if err != nil {
				return fmt.Errorf(tr(cn, "无法检查 systemd 服务 %s 状态", "cannot inspect systemd unit %s"), u)
			}
			if ls != "" && ls != "not-found" {
				return fmt.Errorf(tr(cn, "检测到既有集群服务 %s（LoadState=%s），拒绝误建 K3s", "existing cluster unit %s detected (LoadState=%s); refusing to install K3s"), u, ls)
			}
		}
	}
	for _, port := range requiredPorts {
		if ports[port] {
			return fmt.Errorf(tr(cn, "端口 %s 已被占用，中止安装", "port %s is already listening; aborting"), port)
		}
	}
	return nil
}

func buildSystemdUnit(mode installHostMode, kubeconfigPath, publicURL string) string {
	execArgs := []string{
		installHostBinPath,
		"serve",
		"--addr", installHostListenAddr,
		"--public-url", publicURL,
		"--db-dsn", installHostDBPath,
	}
	switch mode {
	case installModeControlPlane:
		execArgs = append(execArgs, "--only-control-plane")
	case installModeCluster:
		execArgs = append(execArgs, "--kubeconfig", installHostK3sKubeconf)
	case installModeKubeconfig:
		execArgs = append(execArgs, "--kubeconfig", kubeconfigPath)
	}
	return fmt.Sprintf(`[Unit]
Description=KubeBerth Control Console
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=%s
StateDirectory=kubeberth
StateDirectoryMode=0700
ExecStart=%s
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
`, installHostDataDir, strings.Join(execArgs, " "))
}

func isControlConsoleReady(code int, body []byte) bool {
	if code != http.StatusOK {
		return false
	}
	var payload struct {
		Mode        string `json:"mode"`
		Initialized *bool  `json:"initialized"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return false
	}
	return payload.Mode == "control" && payload.Initialized != nil
}

func doctorOutputHealthy(out string) bool {
	hasDB := false
	hasAPI := false
	for _, line := range strings.Split(out, "\n") {
		if strings.HasPrefix(line, "[FAIL]") {
			return false
		}
		if strings.HasPrefix(line, "[ OK ] Database") {
			hasDB = true
		}
		if strings.HasPrefix(line, "[ OK ] Kubernetes API") {
			hasAPI = true
		}
	}
	return hasDB && hasAPI
}

func runInstallHost(ctx context.Context, opts installHostOptions, deps installHostDeps) error {
	cn := opts.CN
	mode, err := validateInstallModeFlags(opts)
	if err != nil {
		return err
	}
	kcPath := strings.TrimSpace(opts.KubeconfigPath)

	publicHost := ""
	if strings.TrimSpace(opts.PublicHost) != "" {
		publicHost, err = validatePublicHost(opts.PublicHost, cn)
		if err != nil {
			return err
		}
	} else {
		publicHost = deps.inferLocalIP()
		if publicHost == "" {
			publicHost = "127.0.0.1"
		}
	}
	publicURL := buildPublicURL(publicHost)

	if opts.DryRun {
		if mode == installModeUnset {
			mode = installModeControlPlane
		}
		fmt.Fprintln(deps.stdout, tr(cn,
			"[DRY-RUN] KubeBerth 主机安装预览（无写入、无联网）",
			"[DRY-RUN] KubeBerth host install preview (no writes, no network)",
		))
		fmt.Fprintf(deps.stdout, "  mode=%s\n", mode)
		fmt.Fprintf(deps.stdout, "  public-url=%s\n", publicURL)
		fmt.Fprintf(deps.stdout, "  unit=%s\n", installHostUnitPath)
		if isPrivateOrLoopbackHost(publicHost) {
			fmt.Fprintln(deps.stdout, tr(cn,
				"  说明：当前为内网/本机地址，不代表可从互联网访问；如需外部地址请用 --public-host 覆盖。",
				"  Note: inferred host is private/loopback (not reachable from the internet); use --public-host to override.",
			))
		}
		fmt.Fprintln(deps.stdout, tr(cn,
			"  注意：仅在可信网络试用；请限制来源 IP；明文 HTTP；首个可达者可注册管理员（无默认密码）。",
			"  Notice: trusted networks only; restrict source IPs; plaintext HTTP; first reachable user can register admin (no default password).",
		))
		return nil
	}

	if deps.goos() != "linux" {
		return errors.New(tr(cn, "install-host 仅支持在 Linux 主机上执行（预览请用 --dry-run）", "install-host can only execute on Linux hosts (use --dry-run to preview)"))
	}
	if deps.geteuid() != 0 {
		return errors.New(tr(cn, "install-host 需要 root 权限（请通过 sudo 调用）", "install-host requires root privileges (run via sudo)"))
	}

	if mode == installModeUnset {
		mode, kcPath, err = resolveInteractiveMode(opts, deps)
		if err != nil {
			return err
		}
	}
	if mode == installModeKubeconfig {
		det, verr := validateTrustedStaticKubeconfig(kcPath, deps, cn)
		if verr != nil {
			return fmt.Errorf("%s (%s)", verr.Error(), det.Path)
		}
		kcPath = det.Path
	}

	releaseLock, err := deps.acquireLock(installHostLockDir)
	if err != nil {
		return fmt.Errorf(tr(cn, "检测到并发安装或遗留互斥锁 %s", "concurrent install or stale lock detected at %s"), installHostLockDir)
	}
	defer releaseLock()

	if err := checkHostConflicts(ctx, mode, deps, cn); err != nil {
		return err
	}

	// Pre-change security notice before writing anything.
	fmt.Fprintln(deps.stdout, tr(cn,
		"安全提示：仅限可信网络试用；请限制来源 IP；HTTP 未加密；首个可达者可注册管理员（无默认密码）。",
		"Security notice: trusted networks only; restrict source IPs; plaintext HTTP; first reachable user can register admin (no default password).",
	))

	logFile, err := deps.createLogFile()
	if err != nil {
		return errors.New(tr(cn, "无法创建私有安装日志", "failed to create private install log"))
	}
	defer logFile.Close()
	logPath := logFile.Name()

	fmt.Fprintln(deps.stdout, tr(cn,
		"[2/4] 安装 kubeberth 二进制、数据目录与基础环境…",
		"[2/4] Installing kubeberth binary, data directory, and base environment…",
	))
	selfExe, err := deps.executable()
	if err != nil {
		return fmt.Errorf(tr(cn, "无法定位当前二进制（日志: %s）", "cannot locate current binary (log: %s)"), logPath)
	}
	if err := deps.installBinary(selfExe, installHostBinPath); err != nil {
		return fmt.Errorf(tr(cn, "安装二进制到 %s 失败（日志: %s）", "failed to install binary to %s (log: %s)"), installHostBinPath, logPath)
	}
	if err := deps.mkdirAll(installHostDataDir, 0o700); err != nil {
		return fmt.Errorf(tr(cn, "创建数据目录 %s 失败（日志: %s）", "failed to create data directory %s (log: %s)"), installHostDataDir, logPath)
	}
	if err := deps.chmod(installHostDataDir, 0o700); err != nil {
		return fmt.Errorf(tr(cn, "设置数据目录权限失败（日志: %s）", "failed to set data directory permissions (log: %s)"), logPath)
	}
	if mode == installModeCluster {
		var sb strings.Builder
		if cn {
			sb.WriteString(k8s.ChinaRegistryBootstrapScript())
			sb.WriteByte('\n')
		}
		sb.WriteString(k8s.K3sBootstrapScript(cn))
		k3sCtx, cancel := context.WithTimeout(ctx, deps.k8sTimeout)
		err := deps.runShell(k3sCtx, sb.String(), logFile)
		cancel()
		if err != nil {
			return fmt.Errorf(tr(cn, "K3s 初始化失败（日志: %s）", "K3s bootstrap failed (log: %s)"), logPath)
		}
	}

	fmt.Fprintln(deps.stdout, tr(cn,
		"[3/4] 写入 systemd 服务并等待控制台就绪…",
		"[3/4] Writing systemd service and waiting for console…",
	))
	unit := buildSystemdUnit(mode, kcPath, publicURL)
	if err := deps.writeFile(installHostUnitPath, []byte(unit), 0o644); err != nil {
		return fmt.Errorf(tr(cn, "写入 systemd unit 失败（日志: %s）", "failed to write systemd unit (log: %s)"), logPath)
	}
	if err := deps.runCmd(ctx, "systemctl", []string{"daemon-reload"}, logFile); err != nil {
		return fmt.Errorf(tr(cn, "systemctl daemon-reload 失败（日志: %s）", "systemctl daemon-reload failed (log: %s)"), logPath)
	}
	if err := deps.runCmd(ctx, "systemctl", []string{"enable", "--now", "kubeberth"}, logFile); err != nil {
		return fmt.Errorf(tr(cn, "启动 kubeberth 服务失败（日志: %s）", "failed to start kubeberth service (log: %s)"), logPath)
	}

	deadline := deps.now().Add(deps.consoleTimeout)
	consoleReady := false
	for deps.now().Before(deadline) {
		reqCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		code, body, gerr := deps.httpGet(reqCtx, "http://127.0.0.1:"+installHostPort+"/api/v1/auth/status")
		cancel()
		if gerr == nil && isControlConsoleReady(code, body) {
			consoleReady = true
			break
		}
		deps.sleep(2 * time.Second)
	}
	if !consoleReady {
		return fmt.Errorf(tr(cn, "控制台未在超时内就绪（日志: %s）", "console did not become ready before timeout (log: %s)"), logPath)
	}

	fmt.Fprintf(deps.stdout, tr(cn,
		"控制台已就绪: %s\n",
		"Console is ready: %s\n",
	), publicURL)

	fmt.Fprintln(deps.stdout, tr(cn,
		"[4/4] 核实系统服务、数据库与接入状态…",
		"[4/4] Verifying systemd service, database, and cluster attachment…",
	))
	svcState, svcErr := deps.unitIsActive(ctx, "kubeberth")
	if svcErr != nil || svcState != "active" {
		return fmt.Errorf(tr(cn, "systemd 服务 kubeberth 未处于 active（当前: %s，日志: %s）", "systemd unit kubeberth is not active (state: %s, log: %s)"), svcState, logPath)
	}
	if _, err := deps.probeDB(ctx, "sqlite", installHostDBPath); err != nil {
		return fmt.Errorf(tr(cn, "SQLite 只读检查失败（日志: %s）", "read-only SQLite probe failed (log: %s)"), logPath)
	}

	if mode == installModeControlPlane {
		fmt.Fprintln(deps.stdout, tr(cn,
			"当前为仅平台模式，未探测或接入任何 Kubernetes 集群；可稍后在控制台「集群管理」手动接入。",
			"Control-plane only mode: no Kubernetes cluster was probed or attached. Connect a cluster later under Clusters in the console.",
		))
	} else {
		docKC := installHostK3sKubeconf
		if mode == installModeKubeconfig {
			docKC = kcPath
		}
		docCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
		docOut, docErr := deps.runCmdOutput(docCtx, installHostBinPath, []string{"doctor", "--kubeconfig", docKC, "--db-driver", "sqlite", "--db-dsn", installHostDBPath})
		cancel()
		_, _ = fmt.Fprintf(logFile, "\n--- doctor (err=%v) ---\n%s\n", docErr, docOut)
		if docErr != nil || !doctorOutputHealthy(docOut) {
			return fmt.Errorf(tr(cn,
				"控制台可用，但集群未就绪或 API 检查未通过，请在控制台「集群管理」手工接入（日志: %s）",
				"console is reachable, but cluster is not ready or API check failed; attach manually under Clusters in the console (log: %s)",
			), logPath)
		}
		attached, herr := deps.checkHostCluster(ctx, installHostDBPath)
		if herr != nil || !attached {
			return fmt.Errorf(tr(cn,
				"控制台可用，但未在数据库中确认 id=host 的集群登记，请在控制台「集群管理」手工接入（日志: %s）",
				"console is reachable, but cluster record id=host was not confirmed in database; attach manually under Clusters in the console (log: %s)",
			), logPath)
		}
		if mode == installModeCluster {
			kDeadline := deps.now().Add(deps.k8sTimeout)
			nodeOK, dnsOK := false, false
			for deps.now().Before(kDeadline) {
				if !nodeOK {
					c, cancel := context.WithTimeout(ctx, 5*time.Second)
					out, err := deps.runCmdOutput(c, "kubectl", []string{"--kubeconfig", installHostK3sKubeconf, "get", "nodes", "--request-timeout=5s", "-o", "jsonpath={range .items[*]}{range .status.conditions[?(@.type==\"Ready\")]}{.status}{\"\\n\"}{end}{end}"})
					cancel()
					if err == nil && strings.Contains("\n"+out+"\n", "\nTrue\n") {
						nodeOK = true
					}
				}
				if !dnsOK {
					c, cancel := context.WithTimeout(ctx, 5*time.Second)
					out, err := deps.runCmdOutput(c, "kubectl", []string{"--kubeconfig", installHostK3sKubeconf, "-n", "kube-system", "get", "pods", "-l", "k8s-app=kube-dns", "--request-timeout=5s", "-o", "jsonpath={range .items[*]}{range .status.conditions[?(@.type==\"Ready\")]}{.status}{\"\\n\"}{end}{end}"})
					cancel()
					if err == nil && strings.Contains("\n"+out+"\n", "\nTrue\n") {
						dnsOK = true
					}
				}
				if nodeOK && dnsOK {
					break
				}
				deps.sleep(3 * time.Second)
			}
			if !nodeOK || !dnsOK {
				return fmt.Errorf(tr(cn,
					"K3s 组件超时未就绪（NodeReady=%v, CoreDNSReady=%v），控制台可继续访问，请检查集群状态（日志: %s）",
					"K3s components not ready before timeout (NodeReady=%v, CoreDNSReady=%v); console remains reachable (log: %s)",
				), nodeOK, dnsOK, logPath)
			}
		}
	}

	fmt.Fprintf(deps.stdout, tr(cn,
		"安装完成。\n  服务状态: systemctl status kubeberth\n  控制台地址: %s\n  下一步: 打开浏览器注册首个管理员账号。\n  详细日志: %s\n",
		"Install complete.\n  Service status: systemctl status kubeberth\n  Console URL: %s\n  Next step: open your browser to register the first admin account.\n  Detailed log: %s\n",
	), publicURL, logPath)
	return nil
}
