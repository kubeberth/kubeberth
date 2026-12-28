package main

import (
	"errors"
	"fmt"
	"net"
	"os"
	"strconv"
	"strings"

	"github.com/kubeberth/kubeberth/internal/k8s"
)

const sshForwardLocalPort = "18080"

type listenAccessInfo struct {
	Scheme          string
	Host            string
	Port            string
	IsLoopback      bool
	LocalURL        string // actual local URL on the host (e.g. http://127.0.0.1:8080 or http://[::1]:9443)
	SSHTarget       string // remote target inside ssh -L 127.0.0.1:18080:<sshTarget>
	SSHLocalURL     string // matching local browser URL after SSH forwarding (e.g. http://127.0.0.1:18080)
	DisplayBase     string // primary URL for UI/OpenAPI/MCP display
	HasCustomPubURL bool   // true when --public-url was explicitly supplied and differs from LocalURL
}

// resolveListenAccess computes truthful local access URLs and SSH forwarding targets
// without ever interpolating untrusted --public-url input into shell commands.
func resolveListenAccess(addr, publicURL, scheme string) listenAccessInfo {
	if scheme == "" {
		scheme = "http"
	}
	trimmedAddr := strings.TrimSpace(addr)
	trimmedPub := strings.TrimRight(strings.TrimSpace(publicURL), "/")

	host, port, err := net.SplitHostPort(trimmedAddr)
	if err != nil {
		base := trimmedPub
		if base == "" {
			base = fmt.Sprintf("%s://localhost%s", scheme, trimmedAddr)
		}
		return listenAccessInfo{
			Scheme:      scheme,
			DisplayBase: base,
		}
	}

	isLoopback := false
	localHost := host
	if strings.EqualFold(host, "localhost") {
		isLoopback = true
		localHost = "127.0.0.1"
	} else if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
		isLoopback = true
		localHost = ip.String()
	}

	if isLoopback {
		localURL := fmt.Sprintf("%s://%s", scheme, net.JoinHostPort(localHost, port))
		sshTarget := net.JoinHostPort(localHost, port)
		sshLocalURL := fmt.Sprintf("%s://127.0.0.1:%s", scheme, sshForwardLocalPort)
		return listenAccessInfo{
			Scheme:          scheme,
			Host:            localHost,
			Port:            port,
			IsLoopback:      true,
			LocalURL:        localURL,
			SSHTarget:       sshTarget,
			SSHLocalURL:     sshLocalURL,
			DisplayBase:     localURL,
			HasCustomPubURL: trimmedPub != "" && !strings.EqualFold(trimmedPub, localURL),
		}
	}

	displayBase := trimmedPub
	if displayBase == "" {
		dispHost := host
		if dispHost == "" || dispHost == "0.0.0.0" || dispHost == "::" {
			dispHost = "localhost"
		}
		displayBase = fmt.Sprintf("%s://%s", scheme, net.JoinHostPort(dispHost, port))
	}
	return listenAccessInfo{
		Scheme:      scheme,
		Host:        host,
		Port:        port,
		IsLoopback:  false,
		LocalURL:    displayBase,
		DisplayBase: displayBase,
	}
}

// formatSSHTunnelCommand builds a copyable, standalone, rootless SSH local port-forwarding command
// that avoids shell redirection tokens (< >) and never interpolates untrusted input.
// Callers must set KB_SSH_TARGET (e.g. export KB_SSH_TARGET=deploy@203.0.113.10) before running it.
func formatSSHTunnelCommand(addr string) string {
	info := resolveListenAccess(addr, "", "http")
	if !info.IsLoopback || info.Port == "" || info.SSHTarget == "" {
		return ""
	}
	if n, err := strconv.Atoi(info.Port); err != nil || n < 1 || n > 65535 {
		return ""
	}
	return fmt.Sprintf("ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:%s:%s \"$KB_SSH_TARGET\"", sshForwardLocalPort, info.SSHTarget)
}

func isSafeHostLiteral(value string) bool {
	if value == "" || len(value) > 253 {
		return false
	}
	if strings.HasPrefix(value, "-") {
		return false
	}
	if strings.IndexFunc(value, func(c rune) bool {
		return !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.ContainsRune(".:-", c))
	}) >= 0 {
		return false
	}
	if strings.Contains(value, ":") && net.ParseIP(value) == nil {
		return false
	}
	return true
}

type serveBannerParams struct {
	Version     string
	Addr        string
	PublicURL   string
	Scheme      string
	StorageDesc string
	EncEnabled  bool
	TLSCert     string
	Created     bool
	AdminUser   string
	NeedsSetup  bool
}

func formatServeBannerLines(p serveBannerParams) []string {
	access := resolveListenAccess(p.Addr, p.PublicURL, p.Scheme)
	var lines []string
	lines = append(lines,
		"=======================================================",
		fmt.Sprintf("  KubeBerth Control Mode (%s)", p.Version),
		fmt.Sprintf("  Listen Addr:  %s", p.Addr),
		fmt.Sprintf("  Web UI & API: %s", access.DisplayBase),
		fmt.Sprintf("  AI OpenAPI:   %s/openapi/v1", access.DisplayBase),
		fmt.Sprintf("  AI MCP URL:   %s/mcp", access.DisplayBase),
	)
	if access.IsLoopback && access.HasCustomPubURL {
		lines = append(lines, "  Public URL:   configured for announced links only (loopback listener requires local access, SSH tunnel, or reverse proxy)")
	}
	lines = append(lines, fmt.Sprintf("  Database:     %s (AES-256-GCM=%v)", p.StorageDesc, p.EncEnabled))
	if p.TLSCert != "" {
		lines = append(lines, fmt.Sprintf("  HTTPS/TLS:    enabled (%s)", p.TLSCert))
	}
	if p.Created {
		lines = append(lines,
			"-------------------------------------------------------",
			fmt.Sprintf("  Initial Admin Created: %s", p.AdminUser),
		)
	} else if p.NeedsSetup {
		lines = append(lines, "-------------------------------------------------------")
		if access.IsLoopback {
			lines = append(lines,
				"  First-Boot Setup Required (loopback-only listener):",
				fmt.Sprintf("    On this host, open: %s", access.LocalURL),
			)
			if sshCmd := formatSSHTunnelCommand(p.Addr); sshCmd != "" {
				lines = append(lines,
					"    From a remote workstation, set KB_SSH_TARGET to your SSH user and host (e.g. export KB_SSH_TARGET=deploy@203.0.113.10; root not required), then run:",
					"    "+sshCmd,
					fmt.Sprintf("    Then open in your local browser: %s", access.SSHLocalURL),
				)
			}
			if access.HasCustomPubURL {
				lines = append(lines, "    Note: --public-url is only announced in generated configs; do not open it directly unless fronted by a reverse proxy.")
			}
		} else {
			lines = append(lines,
				"  First-Boot Setup Required:",
				fmt.Sprintf("    Open %s in your browser to register the first Admin account.", access.DisplayBase),
			)
		}
	}
	lines = append(lines, "=======================================================")
	return lines
}

type bootstrapStep struct {
	Title string
	Cmd   string
}

func numberBootstrapSteps(raw []bootstrapStep) []bootstrapStep {
	total := len(raw)
	out := make([]bootstrapStep, total)
	for i, st := range raw {
		out[i] = bootstrapStep{
			Title: fmt.Sprintf("%d/%d %s", i+1, total, st.Title),
			Cmd:   st.Cmd,
		}
	}
	return out
}

type initClusterPostCheckParams struct {
	KubeconfigPath   string
	InstallSystemd   bool
	WithEnvoyGateway bool
	ChinaMirror      bool
	DryRun           bool
	ExecutedSteps    int
	Addr             string
	PublicHost       string
}

func formatInitClusterCompletionLines(p initClusterPostCheckParams) []string {
	var lines []string
	switch {
	case p.DryRun:
		lines = append(lines,
			"",
			"After applying this plan, verify cluster and service status separately (background system Pods such as CoreDNS and local-path-provisioner may still be starting):",
		)
	case p.ExecutedSteps > 0:
		lines = append(lines,
			"",
			"Bootstrap steps executed. Background components and system Pods (e.g. CoreDNS, local-path-provisioner) may still be starting; verify cluster and service status separately:",
		)
	default:
		lines = append(lines,
			"",
			"No bootstrap steps were required (cluster already detected and no optional components selected). Verify cluster and service status separately:",
		)
	}

	lines = append(lines, fmt.Sprintf("  KUBECONFIG=%s kubectl get nodes,pods -A", p.KubeconfigPath))

	if p.InstallSystemd {
		lines = append(lines,
			"  systemctl status kubeberth --no-pager",
			fmt.Sprintf("  /usr/local/bin/kubeberth doctor --kubeconfig %s --db-dsn /var/lib/kubeberth/kubeberth.db", p.KubeconfigPath),
		)
		access := resolveListenAccess(p.Addr, "", "http")
		if access.IsLoopback {
			lines = append(lines, fmt.Sprintf("  Local console address on this host: %s", access.LocalURL))
			if sshCmd := formatSSHTunnelCommand(p.Addr); sshCmd != "" {
				lines = append(lines,
					"  From a remote workstation, set KB_SSH_TARGET to your SSH user and host (e.g. export KB_SSH_TARGET=deploy@203.0.113.10; root not required), then run:",
					"  "+sshCmd,
					fmt.Sprintf("  Then open in your local browser: %s", access.SSHLocalURL),
				)
			}
		} else {
			lines = append(lines, fmt.Sprintf("  Console listen address: %s", access.DisplayBase))
		}
	} else {
		lines = append(lines,
			fmt.Sprintf("  Start KubeBerth manually (example): kubeberth serve --addr 127.0.0.1:8080 --kubeconfig %s", p.KubeconfigPath),
			fmt.Sprintf("  After kubeberth serve initializes its database, run: kubeberth doctor --kubeconfig %s --db-dsn ./data/kubeberth.db", p.KubeconfigPath),
		)
	}
	if !p.WithEnvoyGateway {
		lines = append(lines, "  Note: No gateway selected; existing cluster gateways are untouched.")
	} else if cleaned := strings.Trim(strings.TrimSpace(p.PublicHost), "[]"); cleaned != "" && isSafeHostLiteral(cleaned) {
		lines = append(lines, fmt.Sprintf("Recommended wildcard domain for dev routes (zero DNS setup): %s.nip.io", cleaned))
	}
	if p.ChinaMirror {
		lines = append(lines, "  提示：系统组件与镜像拉取仍需时间就绪，可通过本机 SSH 隧道访问控制台并按实际路径核验目标数据库。")
	}
	return lines
}

// formatDoctorDBLine formats the read-only ProbeDatabase result without ever echoing raw DSNs.
func formatDoctorDBLine(driver, desc string, err error) string {
	normDriver := strings.ToLower(strings.TrimSpace(driver))
	if normDriver == "" {
		normDriver = "sqlite"
	}
	if err == nil {
		return fmt.Sprintf("[ OK ] Database: %s", desc)
	}
	if errors.Is(err, os.ErrNotExist) || strings.Contains(strings.ToLower(err.Error()), "does not exist") {
		return fmt.Sprintf("[WARN] Database (%s): not initialized yet (%v; start `kubeberth serve` first or pass `--db-dsn`)", normDriver, err)
	}
	return fmt.Sprintf("[FAIL] Database (%s): %v", normDriver, err)
}

func formatGatewayDoctorLines(std k8s.GatewayAdapterStatus, classes, gws []string) []string {
	var lines []string
	if std.HTTPRouteReady {
		lines = append(lines, "[ OK ] Gateway API HTTPRoute v1 CRD: installed")
	} else {
		lines = append(lines, "[WARN] Gateway API HTTPRoute v1 CRD missing (optional; use port-forward or configure a gateway via Cluster Add-ons / 集群组件 if external routes are needed)")
	}
	if std.TCPRouteReady {
		ver := strings.TrimSpace(std.TCPRouteVersion)
		switch ver {
		case "v1":
			lines = append(lines, "[ OK ] Gateway API TCPRoute v1 CRD: installed")
		case "v1alpha2":
			lines = append(lines, "[ OK ] Gateway API TCPRoute v1alpha2 CRD: installed")
		default:
			lines = append(lines, "[ OK ] Gateway API TCPRoute CRD: installed")
		}
	} else {
		lines = append(lines, "[WARN] Gateway API TCPRoute CRD: not installed / 未安装（可选；TCP 路由不可用，不影响 HTTP 路由）")
	}
	lines = append(lines, fmt.Sprintf("[INFO] GatewayClasses: %v | Gateways: %v", classes, gws))
	if strings.Contains(std.DetectedDetail, "no Accepted GatewayClass controller") {
		lines = append(lines, "[WARN] Gateway controller: no Accepted GatewayClass controller detected yet (CRDs alone do not route traffic; optional — configure via Cluster Add-ons if external routes are needed; do not force Envoy Gateway on clusters with Gateway API v1.7)")
	} else if len(classes) == 0 && (std.HTTPRouteReady || std.TCPRouteReady) {
		lines = append(lines, "[WARN] Gateway controller: CRDs installed but no GatewayClass controller detected yet (optional; configure via Cluster Add-ons if external routes are needed)")
	} else if len(classes) > 0 {
		lines = append(lines, fmt.Sprintf("[ OK ] Gateway controller: active GatewayClass(es) detected (%s)", strings.Join(classes, ", ")))
	}
	return lines
}
