package main

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/kubeberth/kubeberth/cmd/kubeberth/version"
	"github.com/kubeberth/kubeberth/internal/bundle"
	"github.com/kubeberth/kubeberth/internal/events"
	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/helm"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/provider"
	"github.com/kubeberth/kubeberth/internal/server"
	"github.com/kubeberth/kubeberth/internal/store"
	"github.com/spf13/cobra"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
)

func main() {
	if helm.RunMarketWorker() {
		return
	}
	rootCmd := &cobra.Command{
		Use:   "kubeberth",
		Short: "Kubernetes Governance for Coding Agents",
	}
	rootCmd.AddCommand(newServeCmd(), newLoginCmd(), newSyncCmd(), newInitClusterCmd(), newDoctorCmd(), newBackupCmd(), newResetPasswordCmd(), newDeliverCmd(), newVersionCmd())
	if err := rootCmd.Execute(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func newServeCmd() *cobra.Command {
	var (
		addr             string
		publicURL        string
		kubeconfigPath   string
		dbDriver         string
		dbDSN            string
		memoryMode       bool
		adminUser        string
		adminPass        string
		encryptionKey    string
		tlsCert          string
		tlsKey           string
		tlsSelfSigned    bool
		accessPackCAFile string
	)

	cmd := &cobra.Command{
		Use:   "serve",
		Short: "Start KubeBerth Control Console (Pure-Go SQLite default, optional PostgreSQL/MySQL, Gateway API & AI OpenAPI)",
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			k8sMgr := k8s.NewManager()

			if !memoryMode {
				dsnForKey := dbDSN
				if dbDriver == "sqlite" && dsnForKey == "" {
					dsnForKey = "./data/kubeberth.db"
				}
				if err := store.InitEncryptionKey(encryptionKey, dsnForKey); err != nil {
					return fmt.Errorf("init encryption key: %w", err)
				}
			} else if encryptionKey != "" {
				_ = store.InitEncryptionKey(encryptionKey, ":memory:")
			}

			var (
				repo        store.Repository
				storageDesc string
			)
			if memoryMode {
				repo = store.NewMemoryStore()
				storageDesc = "in-memory (ephemeral test mode)"
			} else {
				sqlRepo, err := store.OpenSQLStore(dbDriver, dbDSN)
				if err != nil {
					return err
				}
				repo = sqlRepo
				storageDesc = sqlRepo.DriverName()
			}
			defer repo.Close()

			// Auto-register host K8s cluster if kubeconfig is available
			if hostCfg, rawKC, _, err := loadHostRestConfig(kubeconfigPath); err == nil {
				if err := ensureHostClusterRegistered(ctx, repo, k8sMgr, hostCfg, rawKC); err != nil {
					log.Printf("warning: auto-register host cluster failed: %v", err)
				}
			}

			authProvider := ext.NewLocalAuthProvider(repo)
			user, _, created, err := authProvider.EnsureDefaults(ctx, adminUser, adminPass)
			if err != nil {
				return fmt.Errorf("bootstrap defaults: %w", err)
			}

			reg := ext.NewRegistry(authProvider)
			pluginRunner := ext.NewWebhookPluginRunner(repo)
			reg.RegisterProxyMiddleware(pluginRunner)
			reg.RegisterAuditSink(pluginRunner)
			reg.RegisterBundleHook(pluginRunner)

			eventBus := events.NewBus(repo, publicURL)
			providers := provider.NewRegistry()

			if tlsSelfSigned && (tlsCert == "" || tlsKey == "") {
				certDir := "./data"
				if dbDriver == "sqlite" && dbDSN != "" && dbDSN != ":memory:" {
					certDir = filepath.Dir(dbDSN)
				}
				cPath, kPath, err := ensureSelfSignedTLS(certDir, publicURL)
				if err != nil {
					return fmt.Errorf("generate self-signed TLS cert: %w", err)
				}
				tlsCert, tlsKey = cPath, kPath
			}
			// Only automatically trust our generated native certificate when it serves the public endpoint.
			// Reverse proxies with a different CA should supply --access-pack-ca explicitly.
			if accessPackCAFile == "" && tlsSelfSigned {
				accessPackCAFile = tlsCert
			}
			accessPackCA, err := loadAccessPackCA(accessPackCAFile)
			if err != nil {
				return err
			}

			srv := server.New(server.Config{
				Addr:         addr,
				AccessPackCA: accessPackCA,
				PublicURL:    publicURL,
				Mode:         "control",
				EventBus:     eventBus,
				Providers:    providers,
			}, repo, k8sMgr, reg)
			srv.StartLeaseSweeper(ctx)
			srv.StartMetricsSampler(ctx)
			srv.StartAutoSleepSweeper(ctx)

			scheme := "http"
			if tlsCert != "" && tlsKey != "" {
				scheme = "https"
			}
			displayBase := strings.TrimRight(strings.TrimSpace(publicURL), "/")
			if displayBase == "" {
				displayBase = fmt.Sprintf("%s://localhost%s", scheme, addr)
			}

			fmt.Println("=======================================================")
			fmt.Printf("  KubeBerth Control Mode (%s)\n", version.Version)
			fmt.Printf("  Listen Addr:  %s\n", addr)
			fmt.Printf("  Web UI & API: %s\n", displayBase)
			fmt.Printf("  AI OpenAPI:   %s/openapi/v1\n", displayBase)
			fmt.Printf("  AI MCP URL:   %s/mcp\n", displayBase)
			fmt.Printf("  Database:     %s (AES-256-GCM=%v)\n", storageDesc, store.EncryptionEnabled())
			if tlsCert != "" && tlsKey != "" {
				fmt.Printf("  HTTPS/TLS:    enabled (%s)\n", tlsCert)
			}
			if created {
				fmt.Println("-------------------------------------------------------")
				fmt.Printf("  Initial Admin Created: %s\n", user)
			} else if cnt, _ := repo.CountLoginMembers(ctx); cnt == 0 {
				fmt.Println("-------------------------------------------------------")
				fmt.Printf("  First-Boot Setup Required:\n    Open %s in your browser to register the first Admin account.\n", displayBase)
			}
			fmt.Println("=======================================================")

			return runHTTPServer(addr, srv.Handler(), tlsCert, tlsKey)
		},
	}

	cmd.Flags().StringVar(&addr, "addr", ":8080", "HTTP listen address")
	cmd.Flags().StringVar(&publicURL, "public-url", "", "Public base URL embedded into kubeconfigs, SKILL.md & notifications")
	cmd.Flags().StringVar(&kubeconfigPath, "kubeconfig", "", "Optional host Kubernetes kubeconfig path (defaults to in-cluster or ~/.kube/config)")
	cmd.Flags().StringVar(&dbDriver, "db-driver", "sqlite", "Metadata database driver: sqlite (default pure-Go) | postgres | mysql")
	cmd.Flags().StringVar(&dbDSN, "db-dsn", "./data/kubeberth.db", "Database file path (SQLite) or DSN connection string (PostgreSQL/MySQL)")
	cmd.Flags().BoolVar(&memoryMode, "memory", false, "Use ephemeral in-memory store for testing")
	cmd.Flags().StringVar(&adminUser, "admin-user", "admin", "Initial admin username (only used if --admin-password is set)")
	cmd.Flags().StringVar(&adminPass, "admin-password", "", "Optional initial admin password (leave empty to register via Web UI on first boot)")
	cmd.Flags().StringVar(&encryptionKey, "encryption-key", "", "Optional AES-256-GCM key for DB secrets at rest (defaults to KUBEBERTH_ENCRYPTION_KEY or auto-generated .kubeberth.key)")
	cmd.Flags().StringVar(&tlsCert, "tls-cert", "", "Optional path to TLS certificate PEM file to enable native HTTPS")
	cmd.Flags().StringVar(&tlsKey, "tls-key", "", "Optional path to TLS private key PEM file to enable native HTTPS")
	cmd.Flags().StringVar(&accessPackCAFile, "access-pack-ca", "", "Public endpoint CA certificate PEM for generated kubeconfigs (never a private key); use system for system trust behind a reverse proxy; otherwise leave empty for default trust")
	cmd.Flags().BoolVar(&tlsSelfSigned, "tls-self-signed", false, "Auto-generate a self-signed ECDSA TLS certificate & start HTTPS immediately")
	return cmd
}

// newLoginCmd enables 100-person scale zero-manual CLI onboarding:
// Employees/PMs run `kubeberth login --server <url> --invite <code> --username <name> --space <app>`
// to join their team, self-vend a guarded Dev Sandbox, and write local kubeconfig.yaml, SKILL.md & mcp.json.
func newLoginCmd() *cobra.Command {
	var (
		serverURL   string
		caFile      string
		inviteCode  string
		username    string
		displayName string
		password    string
		templateID  string
		spaceName   string
		outputDir   string
	)
	cmd := &cobra.Command{
		Use:   "login",
		Short: "Zero-manual employee onboarding: join team via invite code, vend a Dev Sandbox, and write kubeconfig/SKILL.md/mcp.json",
		RunE: func(cmd *cobra.Command, args []string) error {
			base := strings.TrimRight(strings.TrimSpace(serverURL), "/")
			if base == "" {
				return fmt.Errorf("--server is required (e.g. http://203.0.113.10:8080)")
			}
			if strings.TrimSpace(inviteCode) == "" || strings.TrimSpace(username) == "" {
				return fmt.Errorf("--invite and --username are required")
			}
			client, err := onboardingHTTPClient(caFile)
			if err != nil {
				return err
			}
			if strings.HasPrefix(base, "http://") {
				fmt.Fprintln(cmd.ErrOrStderr(), "HTTP compatibility mode sends credentials in clear text; use only on a trusted isolated network and migrate to HTTPS.")
			}

			// 1. Join team via invite code
			joinPayload, _ := json.Marshal(map[string]any{
				"inviteCode":  inviteCode,
				"username":    username,
				"displayName": displayName,
				"password":    password,
			})
			resp, err := client.Post(base+"/api/v1/portal/join", "application/json", bytes.NewReader(joinPayload))
			if err != nil {
				return fmt.Errorf("connect %s: %w", base, err)
			}
			body, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode >= 400 {
				return fmt.Errorf("join failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
			}
			var joinRes struct {
				Token string `json:"token"`
				User  struct {
					Username string `json:"username"`
					Role     string `json:"role"`
				} `json:"user"`
				Team struct {
					Name string `json:"name"`
				} `json:"team"`
			}
			if err := json.Unmarshal(body, &joinRes); err != nil {
				return err
			}
			fmt.Printf("Signed in as @%s (%s) in team %q\n", joinRes.User.Username, joinRes.User.Role, joinRes.Team.Name)

			// 2. Fetch available Space Templates
			reqMe, _ := http.NewRequest(http.MethodGet, base+"/api/v1/portal/me", nil)
			reqMe.Header.Set("Authorization", "Bearer "+joinRes.Token)
			respMe, err := client.Do(reqMe)
			if err != nil {
				return err
			}
			meBody, _ := io.ReadAll(respMe.Body)
			_ = respMe.Body.Close()
			var meRes struct {
				Templates []struct {
					ID   string `json:"id"`
					Name string `json:"name"`
				} `json:"templates"`
				MCPURL     string `json:"mcpUrl"`
				OpenAPIURL string `json:"openApiUrl"`
			}
			_ = json.Unmarshal(meBody, &meRes)

			if templateID == "" && len(meRes.Templates) > 0 {
				templateID = meRes.Templates[0].ID
			}
			if templateID == "" {
				fmt.Println("No Space Templates configured yet. Ask your platform admin to create a Space Template, or visit:")
				fmt.Printf("  %s/#/portal\n", base)
				return nil
			}
			if strings.TrimSpace(spaceName) == "" {
				spaceName = fmt.Sprintf("%s-dev", username)
			}

			// 3. Vend guarded Dev Sandbox & receive AI Access Pack
			vendPayload, _ := json.Marshal(map[string]any{
				"templateId":  templateID,
				"name":        spaceName,
				"description": "Self-vended via kubeberth login CLI",
			})
			reqVend, _ := http.NewRequest(http.MethodPost, base+"/api/v1/portal/spaces", bytes.NewReader(vendPayload))
			reqVend.Header.Set("Authorization", "Bearer "+joinRes.Token)
			reqVend.Header.Set("Content-Type", "application/json")
			respVend, err := client.Do(reqVend)
			if err != nil {
				return err
			}
			vendBody, _ := io.ReadAll(respVend.Body)
			_ = respVend.Body.Close()
			if respVend.StatusCode >= 400 {
				return fmt.Errorf("vend sandbox failed (%d): %s", respVend.StatusCode, strings.TrimSpace(string(vendBody)))
			}
			var pack struct {
				RawToken        string `json:"rawToken"`
				KubeconfigYAML  string `json:"kubeconfigYaml"`
				SkillMD         string `json:"skillMd"`
				MCPURL          string `json:"mcpUrl"`
				AIAccessPackB64 string `json:"aiAccessPackB64"`
				Space           struct {
					Name      string `json:"name"`
					Namespace string `json:"namespace"`
				} `json:"space"`
				AIKit struct {
					KitHash    string `json:"kitHash"`
					SkillCount int    `json:"skillCount"`
					MCPCount   int    `json:"mcpCount"`
				} `json:"aiKit"`
			}
			if err := json.Unmarshal(vendBody, &pack); err != nil {
				return err
			}

			if err := os.MkdirAll(outputDir, 0o700); err != nil {
				return err
			}
			if pack.AIAccessPackB64 != "" {
				if zipRaw, err := base64.StdEncoding.DecodeString(pack.AIAccessPackB64); err == nil {
					if err := extractPackZipSafely(zipRaw, outputDir); err != nil {
						return fmt.Errorf("extract AI workspace pack: %w", err)
					}
				}
			}
			kcFile := filepath.Join(outputDir, "kubeconfig.yaml")
			skillFile := filepath.Join(outputDir, "SKILL.md")
			mcpFile := filepath.Join(outputDir, "mcp.json")
			if err := os.WriteFile(kcFile, []byte(pack.KubeconfigYAML), 0o600); err != nil {
				return err
			}
			if err := os.WriteFile(skillFile, []byte(pack.SkillMD), 0o600); err != nil {
				return err
			}
			mcpCfg := map[string]any{
				"mcpServers": map[string]any{
					"kubeberth": map[string]any{
						"url": pack.MCPURL,
						"headers": map[string]string{
							"Authorization": "Bearer " + pack.RawToken,
						},
					},
				},
			}
			mcpBytes, _ := json.MarshalIndent(mcpCfg, "", "  ")
			if err := os.WriteFile(mcpFile, mcpBytes, 0o600); err != nil {
				return err
			}

			for _, privateFile := range []string{kcFile, skillFile, mcpFile} {
				if err := os.Chmod(privateFile, 0o600); err != nil {
					return err
				}
			}
			fmt.Fprintln(cmd.ErrOrStderr(), "Keep access pack files private. HTTP proxy URLs contain credentials; never paste kubeconfig server URLs or request paths into logs or chat.")

			fmt.Println("=======================================================")
			fmt.Printf("  Dev Sandbox Ready: %s (ns/%s)\n", pack.Space.Name, pack.Space.Namespace)
			fmt.Printf("  Kubeconfig: %s\n", kcFile)
			fmt.Printf("  AI Skills:  %s (%d bundled skills, hash=%s)\n", filepath.Join(outputDir, "skills"), pack.AIKit.SkillCount, pack.AIKit.KitHash)
			fmt.Printf("  MCP Config: %s (%d MCP servers)\n", filepath.Join(outputDir, "mcp", "mcp.template.json"), pack.AIKit.MCPCount)
			fmt.Println("-------------------------------------------------------")
			fmt.Printf("  Quick Setup: %s/install-ai-env.sh --client auto\n", outputDir)
			fmt.Printf("  Next: export KUBECONFIG=%s && kubectl get pods\n", kcFile)
			fmt.Println("=======================================================")
			return nil
		},
	}
	cmd.Flags().StringVar(&caFile, "ca-file", "", "Public endpoint CA PEM for HTTPS onboarding; verification remains enabled")
	cmd.Flags().StringVar(&serverURL, "server", "", "KubeBerth server URL (e.g. http://203.0.113.10:8080)")
	cmd.Flags().StringVar(&inviteCode, "invite", "", "Team invite code (kb-inv-...)")
	cmd.Flags().StringVar(&username, "username", "", "Your employee username (e.g. alice)")
	cmd.Flags().StringVar(&displayName, "display-name", "", "Optional display name")
	cmd.Flags().StringVar(&password, "password", "", "Optional portal password (min 6 chars)")
	cmd.Flags().StringVar(&templateID, "template", "", "Optional Space Template ID (defaults to first available team template)")
	cmd.Flags().StringVar(&spaceName, "space", "", "Dev Sandbox name to create (defaults to <username>-dev)")
	cmd.Flags().StringVar(&outputDir, "output-dir", "./.kubeberth", "Directory to save kubeconfig.yaml, SKILL.md, and mcp.json")
	return cmd
}

func extractPackZipSafely(zipRaw []byte, destDir string) error {
	zr, err := zip.NewReader(bytes.NewReader(zipRaw), int64(len(zipRaw)))
	if err != nil {
		return err
	}
	cleanDest := filepath.Clean(destDir)
	for _, f := range zr.File {
		name := filepath.Clean(f.Name)
		if name == "." || strings.HasPrefix(name, "..") || filepath.IsAbs(name) {
			continue
		}
		target := filepath.Join(cleanDest, name)
		if target != cleanDest && !strings.HasPrefix(target, cleanDest+string(os.PathSeparator)) {
			continue
		}
		if f.FileInfo().IsDir() {
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		rc, err := f.Open()
		if err != nil {
			return err
		}
		data, err := io.ReadAll(io.LimitReader(rc, 2<<20))
		_ = rc.Close()
		if err != nil {
			return err
		}
		mode := os.FileMode(0o644)
		if name == "kubeconfig.yaml" {
			mode = 0o600
		} else if name == "install-ai-env.sh" || (f.Mode()&0o111) != 0 {
			mode = 0o755
		}
		if err := os.WriteFile(target, data, mode); err != nil {
			return err
		}
	}
	return nil
}

// newSyncCmd refreshes team Skills and credential-free MCP templates using an existing KubeBerth
// Bearer token without requiring token rotation.
func newSyncCmd() *cobra.Command {
	var (
		serverURL string
		token     string
		dir       string
		caFile    string
	)
	cmd := &cobra.Command{
		Use:   "sync",
		Short: "Sync latest team Skills & MCP templates without rotating your KubeBerth token",
		RunE: func(cmd *cobra.Command, args []string) error {
			base := strings.TrimRight(strings.TrimSpace(serverURL), "/")
			if base == "" {
				apiURL := strings.TrimSpace(os.Getenv("KB_API"))
				base = strings.TrimSuffix(strings.TrimRight(apiURL, "/"), "/openapi/v1")
			}
			if base == "" {
				return fmt.Errorf("--server or KB_API env is required")
			}
			tok := strings.TrimSpace(token)
			if tok == "" {
				tok = strings.TrimSpace(os.Getenv("KB_TOKEN"))
			}
			if tok == "" {
				return fmt.Errorf("--token or KB_TOKEN env is required")
			}
			client, err := onboardingHTTPClient(caFile)
			if err != nil {
				return err
			}
			req, err := http.NewRequest(http.MethodGet, base+"/openapi/v1/ai-kit", nil)
			if err != nil {
				return err
			}
			req.Header.Set("Authorization", "Bearer "+tok)
			resp, err := client.Do(req)
			if err != nil {
				return fmt.Errorf("fetch team AI kit: %w", err)
			}
			body, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode >= 400 {
				return fmt.Errorf("sync failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
			}
			var res struct {
				TeamName    string `json:"teamName"`
				KitHash     string `json:"kitHash"`
				SyncPackB64 string `json:"syncPackB64"`
				Summary     struct {
					SkillCount int      `json:"skillCount"`
					MCPCount   int      `json:"mcpCount"`
					SkillSlugs []string `json:"skillSlugs"`
				} `json:"summary"`
			}
			if err := json.Unmarshal(body, &res); err != nil {
				return err
			}
			zipRaw, err := base64.StdEncoding.DecodeString(res.SyncPackB64)
			if err != nil {
				return fmt.Errorf("decode sync archive: %w", err)
			}
			targetDir := strings.TrimSpace(dir)
			if targetDir == "" {
				home, _ := os.UserHomeDir()
				targetDir = filepath.Join(home, ".kubeberth", "ai-kit")
			}
			if err := os.MkdirAll(targetDir, 0o755); err != nil {
				return err
			}
			if err := extractPackZipSafely(zipRaw, targetDir); err != nil {
				return err
			}
			fmt.Println("=======================================================")
			fmt.Printf("  Team AI Kit Synced: %s (hash=%s)\n", res.TeamName, res.KitHash)
			fmt.Printf("  Skills (%d): %s\n", res.Summary.SkillCount, strings.Join(res.Summary.SkillSlugs, ", "))
			fmt.Printf("  MCPs:       %d\n", res.Summary.MCPCount)
			fmt.Printf("  Output:     %s\n", targetDir)
			fmt.Println("-------------------------------------------------------")
			fmt.Printf("  Apply to local AI clients: %s/install-ai-env.sh --client auto\n", targetDir)
			fmt.Println("=======================================================")
			return nil
		},
	}
	cmd.Flags().StringVar(&serverURL, "server", "", "KubeBerth server URL (or read from KB_API env)")
	cmd.Flags().StringVar(&token, "token", "", "KubeBerth Bearer token (or read from KB_TOKEN env)")
	cmd.Flags().StringVar(&dir, "dir", "", "Target directory to unpack synced skills & MCP templates (default ~/.kubeberth/ai-kit)")
	cmd.Flags().StringVar(&caFile, "ca-file", "", "Public endpoint CA PEM for HTTPS verification")
	return cmd
}

// newInitClusterCmd bootstraps a single-node Kubernetes cluster on a clean Linux host:
// 1. Optional China containerd registry mirrors (/etc/rancher/k3s/registries.yaml)
// 2. Official k3s (--disable traefik so Gateway API owns port 80/443 cleanly if enabled)
// 3. Optional Gateway API v1.6.1 Experimental CRDs (with safe-upgrades) via --with-envoy-gateway
// 4. Optional Envoy Gateway controller (real Gateway API data plane) via --with-envoy-gateway
// 5. Optional systemd service unit for KubeBerth itself via --install-systemd
func newInitClusterCmd() *cobra.Command {
	var (
		sources          k8s.BootstrapSources
		chinaMirror      bool
		withEnvoyGateway bool
		installSystemd   bool
		publicHost       string
		addr             string
		dryRun           bool
	)
	cmd := &cobra.Command{
		Use:   "init-cluster",
		Short: "Bootstrap a clean Linux host with k3s (optional: --with-envoy-gateway, --install-systemd)",
		Long:  "Bootstrap a clean Linux host with k3s. Gateway API CRDs + Envoy Gateway and the kubeberth systemd service are optional and only added with --with-envoy-gateway / --install-systemd. For existing clusters, reuse or install gateways from Cluster Add-ons; do not force Envoy Gateway onto clusters that already have Gateway API v1.7 CRDs.",
		RunE: func(cmd *cobra.Command, args []string) error {
			if err := sources.Validate(); err != nil {
				return err
			}
			var steps []struct {
				Title string
				Cmd   string
			}

			if chinaMirror {
				mirrorScript := k8s.ChinaRegistryBootstrapScript()
				steps = append(steps, struct{ Title, Cmd string }{"1. Configure containerd China registry mirrors", mirrorScript})
			}

			k3sCmd := k8s.K3sBootstrapScript(chinaMirror)
			if _, err := os.Stat("/etc/rancher/k3s/k3s.yaml"); err != nil {
				if _, err2 := os.Stat("/etc/rancher/rke2/rke2.yaml"); err2 != nil {
					steps = append(steps, struct{ Title, Cmd string }{"2. Install lightweight k3s (--disable traefik, keeping servicelb + local-path)", k3sCmd})
				}
			}

			kcPath := "/etc/rancher/k3s/k3s.yaml"
			if _, err := os.Stat("/etc/rancher/rke2/rke2.yaml"); err == nil {
				kcPath = "/etc/rancher/rke2/rke2.yaml"
			}

			if withEnvoyGateway {
				steps = append(steps, struct{ Title, Cmd string }{
					"3. Check/reuse Gateway API CRDs, install v1.6.1 experimental (with safe-upgrades) only if absent",
					"export KUBECONFIG=" + kcPath + "\n" + sources.GatewayScript(),
				})
				egApplyCmd := "export KUBECONFIG=" + kcPath + "\n" + sources.EnvoyScript()

				steps = append(steps, struct{ Title, Cmd string }{
					"4. Install Envoy Gateway controller (real Gateway API HTTP/TCP data plane)",
					fmt.Sprintf("%s\nKUBECONFIG=%s kubectl wait --timeout=5m -n envoy-gateway-system deployment/envoy-gateway --for=condition=Available", egApplyCmd, kcPath),
				})
				egClass := "export KUBECONFIG=" + kcPath + "\n" + k8s.EnvoyGatewayClassBootstrapScript()
				steps = append(steps, struct{ Title, Cmd string }{"5. Register Envoy GatewayClass (eg)", egClass})
			}

			if installSystemd {
				pubURL, err := bootstrapPublicURL(publicHost, addr)
				if err != nil {
					return err
				}
				unitScript := fmt.Sprintf(`mkdir -p /var/lib/kubeberth && cat <<'EOF' > /etc/systemd/system/kubeberth.service
[Unit]
Description=KubeBerth - Kubernetes Governance for Coding Agents
After=network-online.target k3s.service
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/var/lib/kubeberth
ExecStart=/usr/local/bin/kubeberth serve --addr %s --public-url %s --kubeconfig %s --db-driver sqlite --db-dsn /var/lib/kubeberth/kubeberth.db
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload && systemctl enable --now kubeberth`, addr, pubURL, kcPath)
				steps = append(steps, struct{ Title, Cmd string }{"6. Install & start kubeberth systemd service", unitScript})
			}

			fmt.Println("=======================================================")
			fmt.Println("  KubeBerth Clean-Host Bootstrap Plan")
			if !withEnvoyGateway {
				fmt.Println("  Gateway: skipped (optional). Platform can start without a gateway.")
				fmt.Println("  To install Envoy Gateway on a clean host, pass --with-envoy-gateway.")
				fmt.Println("  For existing clusters, reuse/install via Cluster Add-ons (do not force Envoy Gateway onto Gateway API v1.7).")
			}
			if !installSystemd {
				fmt.Println("  Systemd: skipped (pass --install-systemd explicitly to install and start kubeberth.service).")
			}
			if installSystemd {
				fmt.Println("  Complete first-admin registration over a trusted local connection or SSH tunnel before exposing the management port. Configure HTTPS before remote onboarding.")
			}
			fmt.Println("=======================================================")
			for _, st := range steps {
				fmt.Printf("\n[%s]\n%s\n", st.Title, st.Cmd)
			}
			if dryRun {
				fmt.Println("\n(--dry-run enabled: no commands executed)")
				return nil
			}
			for _, st := range steps {
				fmt.Printf("\n>>> Running: %s\n", st.Title)
				sh := exec.Command("sh", "-c", st.Cmd)
				sh.Stdout = os.Stdout
				sh.Stderr = os.Stderr
				if err := sh.Run(); err != nil {
					return fmt.Errorf("step %q failed: %w", st.Title, err)
				}
			}
			fmt.Println("\nBootstrap complete! Run `kubeberth doctor --kubeconfig " + kcPath + "` to verify cluster readiness.")
			if publicHost != "" {
				fmt.Printf("Recommended wildcard domain for dev routes (zero DNS setup): %s.nip.io\n", publicHost)
			}
			return nil
		},
	}
	cmd.Flags().StringVar(&sources.GitHubReleaseProxy, "github-release-proxy", "", "Trusted HTTP(S) prefix prepended to full GitHub release URLs; no credentials/query")
	cmd.Flags().StringVar(&sources.GatewayAPISource, "gateway-api-source", "", "Trusted Gateway API manifest HTTP(S) URL or absolute target-host file; overrides proxy")
	cmd.Flags().StringVar(&sources.EnvoyGatewaySource, "envoy-gateway-source", "", "Trusted Envoy manifest HTTP(S) URL or absolute target-host file; overrides proxy")
	cmd.Flags().BoolVar(&chinaMirror, "china-mirror", false, "Configure fresh-cluster China image mirrors & Rancher k3s source; does not proxy GitHub manifests")
	cmd.Flags().BoolVar(&withEnvoyGateway, "with-envoy-gateway", false, "Optionally install Gateway API v1.6.1 CRDs and Envoy Gateway controller (disabled by default; skip on clusters with Gateway API v1.7)")
	cmd.Flags().BoolVar(&installSystemd, "install-systemd", false, "Explicitly create and start /etc/systemd/system/kubeberth.service (disabled by default)")
	cmd.Flags().StringVar(&publicHost, "public-host", "", "Public IP or hostname of this server (used for --public-url and nip.io tip)")
	cmd.Flags().StringVar(&addr, "addr", "127.0.0.1:8080", "KubeBerth listen address; defaults to loopback for first-admin setup (explicit :8080 remains supported)")
	cmd.Flags().BoolVar(&dryRun, "dry-run", false, "Print the complete bootstrap plan without executing it")
	return cmd
}

func newDoctorCmd() *cobra.Command {
	var (
		kubeconfigPath string
		dbDriver       string
		dbDSN          string
	)
	cmd := &cobra.Command{
		Use:   "doctor",
		Short: "Run preflight diagnostics for K8s connectivity, Gateway API CRDs, controllers, StorageClass, and DB",
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := context.Background()
			fmt.Printf("KubeBerth Doctor (%s)\n", version.Version)
			fmt.Println("-------------------------------------------------------")

			// 1. Database check
			sqlRepo, err := store.OpenSQLStore(dbDriver, dbDSN)
			if err != nil {
				fmt.Printf("[FAIL] Database (%s): %v\n", dbDriver, err)
			} else {
				fmt.Printf("[ OK ] Database: %s\n", sqlRepo.DriverName())
				_ = sqlRepo.Close()
			}

			// 2. Host K8s check
			hostCfg, rawKC, src, err := loadHostRestConfig(kubeconfigPath)
			if err != nil {
				fmt.Printf("[FAIL] Kubernetes kubeconfig (%s): %v\n", src, err)
				return nil
			}
			k8sMgr := k8s.NewManager()
			cl := &store.Cluster{ID: "doctor", Name: "host", KubeconfigRaw: rawKC}
			_ = k8sMgr.RegisterRestConfig("doctor", hostCfg)
			meta, err := k8sMgr.InspectRestConfig(ctx, hostCfg)
			if err != nil {
				fmt.Printf("[FAIL] Kubernetes API server: %v\n", err)
				return nil
			}
			fmt.Printf("[ OK ] Kubernetes API: %s (K8s %s, arch=%s)\n", meta.APIServerURL, meta.K8sVersion, meta.Arch)
			if meta.DefaultStorageClass != "" {
				fmt.Printf("[ OK ] Default StorageClass: %s\n", meta.DefaultStorageClass)
			} else {
				fmt.Printf("[WARN] No default StorageClass detected (PVC auto-provisioning requires one)\n")
			}
			if meta.HasMetricsServer {
				fmt.Printf("[ OK ] metrics-server: active\n")
			} else {
				fmt.Printf("[WARN] metrics-server not detected (usage dashboard will fall back to Request estimates)\n")
			}

			// 3. Pure Gateway API CRDs & Controllers
			adapters, classes, gws, err := k8sMgr.DetectClusterGateways(ctx, cl)
			if err != nil {
				fmt.Printf("[FAIL] Gateway API probe: %v\n", err)
				return nil
			}
			if len(adapters) > 0 {
				for _, line := range formatGatewayDoctorLines(adapters[0], classes, gws) {
					fmt.Println(line)
				}
			}
			return nil
		},
	}
	cmd.Flags().StringVar(&kubeconfigPath, "kubeconfig", "", "Kubeconfig path to diagnose")
	cmd.Flags().StringVar(&dbDriver, "db-driver", "sqlite", "Database driver: sqlite | postgres | mysql")
	cmd.Flags().StringVar(&dbDSN, "db-dsn", "./data/kubeberth.db", "Database DSN or SQLite file path")
	return cmd
}

func formatGatewayDoctorLines(std k8s.GatewayAdapterStatus, classes, gws []string) []string {
	var lines []string
	if std.HTTPRouteReady {
		lines = append(lines, "[ OK ] Gateway API HTTPRoute v1 CRD: installed")
	} else {
		lines = append(lines, "[WARN] Gateway API HTTPRoute v1 CRD missing (optional; use port-forward, install via Cluster Add-ons, or pass `kubeberth init-cluster --with-envoy-gateway` on a clean host)")
	}
	if std.TCPRouteReady {
		lines = append(lines, "[ OK ] Gateway API TCPRoute v1alpha2 CRD: installed")
	} else {
		lines = append(lines, "[WARN] Gateway API TCPRoute v1alpha2 Experimental CRD missing (optional; TCP routes unavailable)")
	}
	lines = append(lines, fmt.Sprintf("[INFO] GatewayClasses: %v | Gateways: %v", classes, gws))
	if strings.Contains(std.DetectedDetail, "no Accepted GatewayClass controller") {
		lines = append(lines, "[WARN] No active Gateway API data-plane controller (e.g. Envoy Gateway) has accepted a GatewayClass yet (optional; configure via Cluster Add-ons if external routes are needed; do not force Envoy Gateway on clusters with Gateway API v1.7)")
	}
	return lines
}

func newResetPasswordCmd() *cobra.Command {
	var (
		dbDriver      string
		dbDSN         string
		username      string
		password      string
		passwordStdin bool
	)
	cmd := &cobra.Command{
		Use:   "reset-password",
		Short: "Reset an administrator's console login password in the KubeBerth database",
		RunE: func(cmd *cobra.Command, args []string) error {
			if passwordStdin && cmd.Flags().Changed("password") {
				return fmt.Errorf("use only one of --password or --password-stdin")
			}
			if passwordStdin {
				input, err := io.ReadAll(io.LimitReader(cmd.InOrStdin(), 4097))
				if err != nil {
					return fmt.Errorf("could not read password from standard input")
				}
				if len(input) > 4096 {
					return fmt.Errorf("standard input exceeds password input limit")
				}
				password = strings.TrimSuffix(strings.TrimSuffix(string(input), "\n"), "\r")
			} else if !cmd.Flags().Changed("password") {
				return fmt.Errorf("provide --password-stdin or --password")
			}
			if strings.TrimSpace(password) == "" || len(password) < 6 {
				return fmt.Errorf("new password must contain at least 6 characters and cannot be blank")
			}
			repo, err := store.OpenSQLStore(dbDriver, dbDSN)
			if err != nil {
				return err
			}
			defer repo.Close()
			ctx := context.Background()
			m, err := repo.GetMemberByUsername(ctx, username)
			if err != nil {
				return fmt.Errorf("user %q not found: %w", username, err)
			}
			hash, err := ext.HashPassword(password)
			if err != nil {
				return err
			}
			m.PasswordHash = hash
			m.CanLogin = true
			if err := repo.UpdateMember(ctx, m); err != nil {
				return err
			}
			if err := repo.DeleteSessionsByMemberID(ctx, m.ID); err != nil {
				return fmt.Errorf("password updated, but previous login sessions could not be revoked")
			}
			fmt.Fprintf(cmd.OutOrStdout(), "Password updated and previous login sessions revoked for user %q.\n", username)
			return nil
		},
	}
	cmd.Flags().StringVar(&dbDriver, "db-driver", "sqlite", "Database driver: sqlite | postgres | mysql")
	cmd.Flags().StringVar(&dbDSN, "db-dsn", "./data/kubeberth.db", "Database DSN or SQLite file path")
	cmd.Flags().StringVar(&username, "username", "admin", "Username to reset")
	cmd.Flags().StringVar(&password, "password", "", "New password (min 6 chars)")
	cmd.Flags().BoolVar(&passwordStdin, "password-stdin", false, "Read new password from standard input (optional final newline); avoids command-line exposure")
	return cmd
}

func newDeliverCmd() *cobra.Command {
	var (
		addr           string
		bundlePath     string
		kubeconfigPath string
	)
	cmd := &cobra.Command{
		Use:   "deliver",
		Short: "Start KubeBerth Standalone Delivery Mode (zero login, offline Helm & OCI installer)",
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := context.Background()
			hostCfg, rawKC, srcDesc, err := loadHostRestConfig(kubeconfigPath)
			if err != nil {
				return fmt.Errorf("load target cluster kubeconfig (%s): %w", srcDesc, err)
			}
			k8sMgr := k8s.NewManager()
			repo := store.NewMemoryStore()
			defer repo.Close()

			if err := ensureHostClusterRegistered(ctx, repo, k8sMgr, hostCfg, rawKC); err != nil {
				return fmt.Errorf("connect target cluster: %w", err)
			}

			var loaded *bundle.LoadedBundle
			if bundlePath != "" {
				loaded, err = bundle.InspectOfflineBundle(bundlePath)
				if err != nil {
					return fmt.Errorf("load bundle %s: %w", bundlePath, err)
				}
			}

			srv := server.New(server.Config{
				Addr:         addr,
				Mode:         "delivery",
				LoadedBundle: loaded,
			}, repo, k8sMgr, ext.NewRegistry(nil))

			fmt.Println("=======================================================")
			fmt.Printf("  KubeBerth Standalone Delivery Mode (%s)\n", version.Version)
			fmt.Printf("  Delivery Console: http://%s\n", addr)
			fmt.Printf("  Target Cluster:   %s\n", hostCfg.Host)
			fmt.Println("=======================================================")

			return runHTTPServer(addr, srv.Handler(), "", "")
		},
	}
	cmd.Flags().StringVar(&addr, "addr", "127.0.0.1:8090", "Local temporary Web UI listen address")
	cmd.Flags().StringVar(&bundlePath, "bundle", "", "Optional path to KubeBerth offline bundle (.tar.gz) or Helm chart (.tgz)")
	cmd.Flags().StringVar(&kubeconfigPath, "kubeconfig", "", "Target Kubernetes kubeconfig path (defaults to ~/.kube/config)")
	return cmd
}

func newVersionCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "version",
		Short: "Print KubeBerth version",
		Run: func(cmd *cobra.Command, args []string) {
			fmt.Printf("kubeberth %s\n", version.Version)
		},
	}
}

func runHTTPServer(addr string, handler http.Handler, tlsCert, tlsKey string) error {
	httpServer := &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: 15 * time.Second,
	}
	go func() {
		sigCh := make(chan os.Signal, 1)
		signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
		<-sigCh
		log.Println("Shutting down KubeBerth...")
		shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = httpServer.Shutdown(shutCtx)
	}()
	var err error
	if tlsCert != "" && tlsKey != "" {
		err = httpServer.ListenAndServeTLS(tlsCert, tlsKey)
	} else {
		err = httpServer.ListenAndServe()
	}
	if err != nil && err != http.ErrServerClosed {
		return err
	}
	return nil
}

func loadHostRestConfig(explicitPath string) (*rest.Config, string, string, error) {
	if explicitPath == "" {
		if cfg, err := rest.InClusterConfig(); err == nil {
			cfg.QPS = 80
			cfg.Burst = 160
			return cfg, "", "in-cluster", nil
		}
		explicitPath = os.Getenv("KUBECONFIG")
		if explicitPath == "" {
			home, _ := os.UserHomeDir()
			explicitPath = filepath.Join(home, ".kube", "config")
		}
	}
	raw, err := os.ReadFile(explicitPath)
	if err != nil {
		return nil, "", explicitPath, err
	}
	cfg, err := clientcmd.RESTConfigFromKubeConfig(raw)
	if err != nil {
		return nil, "", explicitPath, err
	}
	cfg.QPS = 80
	cfg.Burst = 160
	return cfg, string(raw), explicitPath, nil
}

func ensureHostClusterRegistered(ctx context.Context, repo store.Repository, k8sMgr *k8s.Manager, hostCfg *rest.Config, rawKC string) error {
	const hostClusterID = "host"
	if err := k8sMgr.RegisterRestConfig(hostClusterID, hostCfg); err != nil {
		return err
	}
	if _, err := repo.GetCluster(ctx, hostClusterID); err == nil {
		return nil
	}
	inspectCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	meta, err := k8sMgr.InspectRestConfig(inspectCtx, hostCfg)
	if err != nil {
		return err
	}
	c := &store.Cluster{
		ID:                  hostClusterID,
		Name:                "host-cluster",
		Env:                 "dev",
		Description:         "Auto-registered host Kubernetes cluster",
		KubeconfigRaw:       rawKC,
		APIServerURL:        meta.APIServerURL,
		K8sVersion:          meta.K8sVersion,
		Arch:                meta.Arch,
		DefaultStorageClass: meta.DefaultStorageClass,
		DefaultIngressClass: meta.DefaultIngressClass,
		HasMetricsServer:    meta.HasMetricsServer,
		PoolConfig:          store.DefaultClusterPoolConfig(),
		Status:              "connected",
	}
	return repo.CreateCluster(ctx, c)
}

func newBackupCmd() *cobra.Command {
	var (
		dbDSN   string
		outPath string
	)
	cmd := &cobra.Command{
		Use:   "backup",
		Short: "Create a consistent 0600 backup archive of SQLite DB + encryption key (.kubeberth.key)",
		RunE: func(cmd *cobra.Command, args []string) error {
			if strings.TrimSpace(dbDSN) == "" {
				dbDSN = "./data/kubeberth.db"
			}
			dbPath := strings.SplitN(dbDSN, "?", 2)[0]
			if _, err := os.Stat(dbPath); err != nil {
				return fmt.Errorf("sqlite database not found at %s: %w", dbPath, err)
			}
			if strings.TrimSpace(outPath) == "" {
				outPath = fmt.Sprintf("kubeberth-backup-%s.tar.gz", time.Now().UTC().Format("20060102-150405"))
			}

			st, err := store.OpenSQLStore("sqlite", dbPath)
			if err != nil {
				return fmt.Errorf("open sqlite for consistent backup: %w", err)
			}
			defer st.Close()

			ctx := context.Background()
			schemaVer, _ := st.SchemaVersion(ctx)

			tmpDir, err := os.MkdirTemp("", "kubeberth-backup-*")
			if err != nil {
				return err
			}
			defer os.RemoveAll(tmpDir)

			snapDB := filepath.Join(tmpDir, "kubeberth.db")
			if err := st.VacuumBackup(ctx, snapDB); err != nil {
				return fmt.Errorf("create consistent SQLite snapshot (VACUUM INTO): %w", err)
			}

			keyPath := filepath.Join(filepath.Dir(dbPath), ".kubeberth.key")
			hasKey := false
			if _, err := os.Stat(keyPath); err == nil {
				hasKey = true
			}

			manifest := map[string]any{
				"kubeberthVersion": version.Version,
				"schemaVersion":    schemaVer,
				"createdAt":        time.Now().UTC().Format(time.RFC3339),
				"sourceDbPath":     dbPath,
				"includesKeyFile":  hasKey,
			}
			manifestBytes, _ := json.MarshalIndent(manifest, "", "  ")

			if dir := filepath.Dir(outPath); dir != "" && dir != "." {
				if err := os.MkdirAll(dir, 0o755); err != nil {
					return err
				}
			}
			outFile, err := os.OpenFile(outPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
			if err != nil {
				return fmt.Errorf("create archive %s: %w", outPath, err)
			}
			defer outFile.Close()

			gz := gzip.NewWriter(outFile)
			tw := tar.NewWriter(gz)

			addBytes := func(name string, data []byte, mode int64) error {
				if err := tw.WriteHeader(&tar.Header{
					Name:    name,
					Mode:    mode,
					Size:    int64(len(data)),
					ModTime: time.Now(),
				}); err != nil {
					return err
				}
				_, err := tw.Write(data)
				return err
			}
			addFile := func(archiveName, srcPath string, mode int64) error {
				data, err := os.ReadFile(srcPath)
				if err != nil {
					return err
				}
				return addBytes(archiveName, data, mode)
			}

			if err := addBytes("manifest.json", manifestBytes, 0o600); err != nil {
				return err
			}
			if err := addFile("kubeberth.db", snapDB, 0o600); err != nil {
				return err
			}
			if hasKey {
				if err := addFile(".kubeberth.key", keyPath, 0o600); err != nil {
					return err
				}
			}
			if err := tw.Close(); err != nil {
				return err
			}
			if err := gz.Close(); err != nil {
				return err
			}

			fmt.Printf("Backup created: %s (mode 0600, schema v%d)\n", outPath, schemaVer)
			if hasKey {
				fmt.Println("Includes: kubeberth.db + .kubeberth.key + manifest.json (STORE SAFELY — contains AES-256-GCM master key)")
			} else {
				fmt.Println("Includes: kubeberth.db + manifest.json (NOTE: no .kubeberth.key found alongside DB; if using --encryption-key, back up that key separately!)")
			}
			fmt.Println("Restore: stop kubeberth, extract kubeberth.db & .kubeberth.key into your data directory, then restart kubeberth.")
			return nil
		},
	}
	cmd.Flags().StringVar(&dbDSN, "db-dsn", "./data/kubeberth.db", "Path to SQLite database file")
	cmd.Flags().StringVarP(&outPath, "out", "o", "", "Output .tar.gz path (default: kubeberth-backup-<timestamp>.tar.gz)")
	return cmd
}
