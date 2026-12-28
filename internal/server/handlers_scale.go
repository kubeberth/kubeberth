package server

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/helm"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/openapi"
	"github.com/kubeberth/kubeberth/internal/store"
	"golang.org/x/crypto/bcrypt"
	"golang.org/x/crypto/ssh"
)

func isGlobalAdmin(id *ext.Identity) bool {
	return id != nil && (id.Role == "admin" || id.Role == "ops")
}

func isTeamLead(id *ext.Identity) bool {
	return id != nil && id.HasAnyLeadRole()
}

// --- 1. First-Boot Admin Registration (Zero Auto-Generated Random Password) ---

func (s *Server) handleAuthStatus(w http.ResponseWriter, r *http.Request) {
	if s.cfg.Mode == "delivery" {
		writeJSON(w, http.StatusOK, map[string]any{"initialized": true, "mode": "delivery"})
		return
	}
	cnt, err := s.store.CountLoginMembers(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	sso, _ := s.store.GetSSOConfig(r.Context())
	ssoEnabled := sso != nil && sso.Enabled && sso.Provider != "" && sso.Provider != "disabled"
	ssoProvider := ""
	if ssoEnabled {
		ssoProvider = sso.Provider
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"initialized": cnt > 0,
		"mode":        s.cfg.Mode,
		"ssoEnabled":  ssoEnabled,
		"ssoProvider": ssoProvider,
	})
}

func (s *Server) handleFirstBootSetup(w http.ResponseWriter, r *http.Request) {
	if s.cfg.Mode == "delivery" {
		writeErr(w, http.StatusForbidden, "setup not available in delivery mode")
		return
	}
	cnt, err := s.store.CountLoginMembers(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if cnt > 0 {
		writeErr(w, http.StatusForbidden, "KubeBerth is already initialized; please sign in with an existing account")
		return
	}
	var req struct {
		Username    string `json:"username"`
		DisplayName string `json:"displayName"`
		Password    string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	req.Username = strings.ToLower(strings.TrimSpace(req.Username))
	if req.Username == "" {
		req.Username = "admin"
	}
	if len(req.Password) < 6 {
		writeErr(w, http.StatusBadRequest, "password must be at least 6 characters")
		return
	}
	if strings.TrimSpace(req.DisplayName) == "" {
		req.DisplayName = "平台管理员"
	}

	// Ensure default team exists
	if _, err := s.store.GetTeam(r.Context(), "default"); err != nil {
		_ = s.store.CreateTeam(r.Context(), &store.Team{
			ID:              "default",
			Name:            "默认团队",
			Description:     "系统内置默认团队，用于成员分组、资源配额管理与审批联系。",
			ApproverName:    req.DisplayName,
			ApproverContact: "请在控制台联系平台管理员",
			Quota: store.ResourceQuotaSpec{
				CPULimit:     "16",
				MemoryLimit:  "32Gi",
				StorageLimit: "200Gi",
				MaxPods:      100,
			},
		})
	}

	hash, err := ext.HashPassword(req.Password)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	m := &store.Member{
		ID:           uuid.NewString(),
		Username:     req.Username,
		DisplayName:  strings.TrimSpace(req.DisplayName),
		TeamID:       "default",
		Role:         "admin",
		CanLogin:     true,
		PasswordHash: hash,
	}
	if err := s.store.CreateMember(r.Context(), m); err != nil {
		writeErr(w, http.StatusConflict, fmt.Sprintf("create initial admin failed: %v", err))
		return
	}

	// Auto sign-in immediately
	id, token, err := s.registry.Auth.AuthenticateCredentials(r.Context(), req.Username, req.Password)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name:     "kb_session",
		Value:    token,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   7 * 24 * 3600,
	})
	writeJSON(w, http.StatusCreated, map[string]any{
		"token": token,
		"user":  id,
	})
}

// --- 2. Web UI Cluster Bootstrap Wizard (Local or Remote SSH with Live Streaming Logs) ---

type BootstrapJob struct {
	mu          sync.Mutex
	ID          string     `json:"id"`
	Mode        string     `json:"mode"` // local | ssh
	ClusterName string     `json:"clusterName"`
	Env         string     `json:"env"`
	TargetHost  string     `json:"targetHost"`
	Status      string     `json:"status"` // running | succeeded | failed
	Step        string     `json:"step"`
	Logs        []string   `json:"logs"`
	ClusterID   string     `json:"clusterId,omitempty"`
	Error       string     `json:"error,omitempty"`
	StartedAt   time.Time  `json:"startedAt"`
	FinishedAt  *time.Time `json:"finishedAt,omitempty"`
}

func (j *BootstrapJob) appendLog(line string) {
	j.mu.Lock()
	defer j.mu.Unlock()
	line = strings.TrimRight(line, "\r\n")
	if line == "" {
		return
	}
	j.Logs = append(j.Logs, line)
	if len(j.Logs) > 500 {
		j.Logs = j.Logs[len(j.Logs)-500:]
	}
}

func (j *BootstrapJob) setStep(step string) {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.Step = step
	j.Logs = append(j.Logs, ">>> "+step)
}

func (j *BootstrapJob) snapshot() map[string]any {
	j.mu.Lock()
	defer j.mu.Unlock()
	logsCopy := make([]string, len(j.Logs))
	copy(logsCopy, j.Logs)
	return map[string]any{
		"id":          j.ID,
		"mode":        j.Mode,
		"clusterName": j.ClusterName,
		"env":         j.Env,
		"targetHost":  j.TargetHost,
		"status":      j.Status,
		"step":        j.Step,
		"logs":        logsCopy,
		"clusterId":   j.ClusterID,
		"error":       j.Error,
		"startedAt":   j.StartedAt,
		"finishedAt":  j.FinishedAt,
	}
}

var (
	bootstrapJobsMu sync.RWMutex
	bootstrapJobs   = map[string]*BootstrapJob{}
)

func (s *Server) handleStartClusterBootstrap(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "global platform admin permission required")
		return
	}
	var req struct {
		k8s.BootstrapSources
		Mode             string `json:"mode"` // local | ssh
		ClusterName      string `json:"clusterName"`
		Env              string `json:"env"`
		SSHHost          string `json:"sshHost"`
		SSHPort          int    `json:"sshPort"`
		SSHUser          string `json:"sshUser"`
		SSHPassword      string `json:"sshPassword"`
		SSHPrivateKey    string `json:"sshPrivateKey"`
		ChinaMirror      *bool  `json:"chinaMirror"`
		WithEnvoyGateway *bool  `json:"withEnvoyGateway"`
		PublicHost       string `json:"publicHost"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	if err := req.BootstrapSources.Validate(); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	mode := strings.ToLower(strings.TrimSpace(req.Mode))
	if mode == "" {
		mode = "local"
	}
	if mode != "local" && mode != "ssh" {
		writeErr(w, http.StatusBadRequest, "mode must be local or ssh")
		return
	}
	if mode == "ssh" && strings.TrimSpace(req.SSHHost) == "" {
		writeErr(w, http.StatusBadRequest, "sshHost is required for remote SSH bootstrap")
		return
	}
	if req.SSHPort == 0 {
		req.SSHPort = 22
	}
	if strings.TrimSpace(req.SSHUser) == "" {
		req.SSHUser = "root"
	}
	if strings.TrimSpace(req.ClusterName) == "" {
		if mode == "ssh" {
			req.ClusterName = "k3s-" + k8s.SanitizeName(req.SSHHost)
		} else {
			req.ClusterName = "local-k3s"
		}
	}
	if strings.TrimSpace(req.Env) == "" {
		req.Env = "dev"
	}
	chinaMirror := true
	if req.ChinaMirror != nil {
		chinaMirror = *req.ChinaMirror
	}
	withEnvoy := false
	if req.WithEnvoyGateway != nil {
		withEnvoy = *req.WithEnvoyGateway
	}
	pubHost := strings.TrimSpace(req.PublicHost)
	if pubHost == "" && mode == "ssh" {
		pubHost = strings.TrimSpace(req.SSHHost)
	}

	job := &BootstrapJob{
		ID:          "boot-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:10],
		Mode:        mode,
		ClusterName: strings.TrimSpace(req.ClusterName),
		Env:         strings.TrimSpace(req.Env),
		TargetHost:  req.SSHHost,
		Status:      "running",
		Step:        "Preparing bootstrap pipeline...",
		Logs:        []string{"KubeBerth cluster setup initialized."},
		StartedAt:   time.Now().UTC(),
	}
	if mode == "local" {
		job.TargetHost = "localhost"
	}
	bootstrapJobsMu.Lock()
	bootstrapJobs[job.ID] = job
	bootstrapJobsMu.Unlock()

	go s.runClusterBootstrapJob(job, req.SSHHost, req.SSHPort, req.SSHUser, req.SSHPassword, req.SSHPrivateKey, chinaMirror, withEnvoy, pubHost, req.BootstrapSources)

	writeJSON(w, http.StatusAccepted, job.snapshot())
}

func (s *Server) handleGetClusterBootstrapJob(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "global platform admin permission required")
		return
	}
	id := chi.URLParam(r, "id")
	bootstrapJobsMu.RLock()
	job, ok := bootstrapJobs[id]
	bootstrapJobsMu.RUnlock()
	if !ok {
		writeErr(w, http.StatusNotFound, "bootstrap job not found")
		return
	}
	writeJSON(w, http.StatusOK, job.snapshot())
}

func (s *Server) runClusterBootstrapJob(job *BootstrapJob, sshHost string, sshPort int, sshUser, sshPass, sshKey string, chinaMirror, withEnvoy bool, publicHost string, sources k8s.BootstrapSources) {
	finish := func(status, errMsg string) {
		now := time.Now().UTC()
		job.mu.Lock()
		job.Status = status
		job.Error = errMsg
		job.FinishedAt = &now
		if errMsg != "" {
			job.Logs = append(job.Logs, "[ERROR] "+errMsg)
		}
		job.mu.Unlock()
	}

	var runCmd func(script string) (string, error)
	var sshClient *ssh.Client

	if job.Mode == "ssh" {
		job.setStep(fmt.Sprintf("Connecting via SSH to %s@%s:%d ...", sshUser, sshHost, sshPort))
		var auths []ssh.AuthMethod
		if strings.TrimSpace(sshKey) != "" {
			signer, err := ssh.ParsePrivateKey([]byte(sshKey))
			if err != nil {
				finish("failed", fmt.Sprintf("invalid SSH private key: %v", err))
				return
			}
			auths = append(auths, ssh.PublicKeys(signer))
		}
		if sshPass != "" {
			auths = append(auths, ssh.Password(sshPass))
		}
		cfg := &ssh.ClientConfig{
			User:            sshUser,
			Auth:            auths,
			HostKeyCallback: ssh.InsecureIgnoreHostKey(),
			Timeout:         15 * time.Second,
		}
		addr := net.JoinHostPort(sshHost, fmt.Sprintf("%d", sshPort))
		cl, err := ssh.Dial("tcp", addr, cfg)
		if err != nil {
			finish("failed", fmt.Sprintf("SSH dial %s failed: %v", addr, err))
			return
		}
		sshClient = cl
		defer sshClient.Close()
		job.appendLog("SSH connection established successfully.")

		runCmd = func(script string) (string, error) {
			sess, err := sshClient.NewSession()
			if err != nil {
				return "", err
			}
			defer sess.Close()
			var outBuf bytes.Buffer
			pr, pw := io.Pipe()
			sess.Stdout = io.MultiWriter(&outBuf, pw)
			sess.Stderr = io.MultiWriter(&outBuf, pw)
			doneScan := make(chan struct{})
			go func() {
				sc := bufio.NewScanner(pr)
				for sc.Scan() {
					job.appendLog(sc.Text())
				}
				close(doneScan)
			}()
			err = sess.Run(script)
			_ = pw.Close()
			<-doneScan
			return outBuf.String(), err
		}
	} else {
		runCmd = func(script string) (string, error) {
			cmd := exec.Command("sh", "-c", script)
			var outBuf bytes.Buffer
			pr, pw := io.Pipe()
			cmd.Stdout = io.MultiWriter(&outBuf, pw)
			cmd.Stderr = io.MultiWriter(&outBuf, pw)
			doneScan := make(chan struct{})
			go func() {
				sc := bufio.NewScanner(pr)
				for sc.Scan() {
					job.appendLog(sc.Text())
				}
				close(doneScan)
			}()
			err := cmd.Run()
			_ = pw.Close()
			<-doneScan
			return outBuf.String(), err
		}
	}

	// Step 1: Configure mirrors only for a fresh cluster without registry settings.
	if chinaMirror {
		job.setStep("Step 1/5: Checking fresh-cluster China containerd mirrors")
		mirrorScript := k8s.ChinaRegistryBootstrapScript()
		if _, err := runCmd(mirrorScript); err != nil {
			finish("failed", fmt.Sprintf("write mirrors failed: %v", err))
			return
		}
	}

	// Step 2: Install k3s (--disable traefik so Gateway API owns port 80/443 cleanly)
	job.setStep("Step 2/5: Checking / installing lightweight k3s (--disable traefik)")
	checkAndInstall := k8s.K3sBootstrapScript(chinaMirror)
	if _, err := runCmd(checkAndInstall); err != nil {
		finish("failed", fmt.Sprintf("k3s install failed: %v", err))
		return
	}

	// Step 3 & 4: Only inspect/install Gateway API CRDs & Envoy Gateway when explicitly requested.
	if withEnvoy {
		job.setStep("Step 3/5: Checking existing Gateway API CRDs before installation")
		gwScript, egScript := clusterBootstrapManifestScripts(sources)
		if _, err := runCmd(gwScript); err != nil {
			finish("failed", fmt.Sprintf("Gateway API CRDs install failed: %v", err))
			return
		}
		job.setStep("Step 4/5: Installing Envoy Gateway v1.10.1 & registering GatewayClass eg")
		if _, err := runCmd(egScript); err != nil {
			finish("failed", fmt.Sprintf("Envoy Gateway install failed: %v", err))
			return
		}
	} else {
		job.setStep("Step 3-4/5: Skipping optional Gateway API / Envoy Gateway installation (not selected)")
	}

	// Step 5: Read kubeconfig and auto-connect cluster into KubeBerth
	job.setStep("Step 5/5: Fetching kubeconfig and connecting cluster into KubeBerth...")
	var rawKC string
	if job.Mode == "local" {
		kcPath := "/etc/rancher/k3s/k3s.yaml"
		if _, err := os.Stat("/etc/rancher/rke2/rke2.yaml"); err == nil {
			kcPath = "/etc/rancher/rke2/rke2.yaml"
		}
		b, err := os.ReadFile(kcPath)
		if err != nil {
			finish("failed", fmt.Sprintf("read local kubeconfig %s: %v", kcPath, err))
			return
		}
		rawKC = string(b)
	} else {
		sess, err := sshClient.NewSession()
		if err != nil {
			finish("failed", fmt.Sprintf("open ssh session for kubeconfig: %v", err))
			return
		}
		out, err := sess.CombinedOutput(`KC=/etc/rancher/k3s/k3s.yaml; [ -f /etc/rancher/rke2/rke2.yaml ] && KC=/etc/rancher/rke2/rke2.yaml; cat $KC`)
		_ = sess.Close()
		if err != nil {
			finish("failed", fmt.Sprintf("read remote kubeconfig: %v", err))
			return
		}
		rawKC = strings.ReplaceAll(string(out), "127.0.0.1", sshHost)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	meta, err := s.k8sMgr.InspectCluster(ctx, rawKC)
	if err != nil {
		finish("failed", fmt.Sprintf("connect bootstrapped cluster failed: %v", err))
		return
	}
	poolCfg := store.DefaultClusterPoolConfig()
	if withEnvoy {
		poolCfg.GatewayPlugin = "envoy-gateway"
		poolCfg.RouteProvider = "envoy-gateway"
	}
	if publicHost != "" {
		poolCfg.PublicHost = publicHost
		if net.ParseIP(publicHost) != nil {
			poolCfg.BaseDomain = publicHost + ".nip.io"
		} else {
			poolCfg.BaseDomain = publicHost
		}
	}

	cl := &store.Cluster{
		ID:                  uuid.NewString(),
		Name:                job.ClusterName,
		Env:                 job.Env,
		Description:         fmt.Sprintf("Bootstrapped via KubeBerth Web UI (%s)", job.TargetHost),
		KubeconfigRaw:       rawKC,
		APIServerURL:        meta.APIServerURL,
		K8sVersion:          meta.K8sVersion,
		Arch:                meta.Arch,
		DefaultStorageClass: meta.DefaultStorageClass,
		DefaultIngressClass: meta.DefaultIngressClass,
		HasMetricsServer:    meta.HasMetricsServer,
		PoolConfig:          poolCfg,
		Status:              "connected",
	}
	if err := s.store.CreateCluster(ctx, cl); err != nil {
		// If cluster with same name exists, suffix with short id
		cl.Name = cl.Name + "-" + cl.ID[:4]
		if err2 := s.store.CreateCluster(ctx, cl); err2 != nil {
			finish("failed", fmt.Sprintf("save cluster to DB: %v", err2))
			return
		}
	}
	job.mu.Lock()
	job.ClusterID = cl.ID
	job.mu.Unlock()
	job.appendLog(fmt.Sprintf("Cluster %q (K8s %s, arch=%s) connected & ready!", cl.Name, cl.K8sVersion, cl.Arch))
	finish("succeeded", "")
}

// --- 3. Module B: Space Templates (Self-Service Sandbox Blueprints) ---

func (s *Server) handleListSpaceTemplates(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	teamID := strings.TrimSpace(r.URL.Query().Get("teamId"))
	if isTeamLead(me) && teamID != "" && !me.IsLeadOf(teamID) {
		writeJSON(w, http.StatusOK, map[string]any{"items": []*store.SpaceTemplate{}})
		return
	}
	if !isAdminOrOps(me) && teamID != "" && (me == nil || !me.HasTeam(teamID)) {
		writeJSON(w, http.StatusOK, map[string]any{"items": []*store.SpaceTemplate{}})
		return
	}
	items, err := s.store.ListSpaceTemplates(r.Context(), teamID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if isTeamLead(me) {
		scoped := make([]*store.SpaceTemplate, 0, len(items))
		for _, tpl := range items {
			if tpl.TeamID == "" || me.IsLeadOf(tpl.TeamID) {
				scoped = append(scoped, tpl)
			}
		}
		items = scoped
	} else if !isGlobalAdmin(me) {
		scoped := make([]*store.SpaceTemplate, 0, len(items))
		for _, tpl := range items {
			if tpl.TeamID == "" || (me != nil && me.HasTeam(tpl.TeamID)) {
				scoped = append(scoped, tpl)
			}
		}
		items = scoped
	}
	clusters, _ := s.store.ListClusters(r.Context())
	cNames := map[string]string{}
	for _, c := range clusters {
		cNames[c.ID] = c.Name
	}
	for _, tpl := range items {
		tpl.ClusterName = cNames[tpl.ClusterID]
	}
	if items == nil {
		items = []*store.SpaceTemplate{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handleCreateSpaceTemplate(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin or team lead permission required")
		return
	}
	var req struct {
		Name               string                  `json:"name"`
		Description        string                  `json:"description"`
		ClusterID          string                  `json:"clusterId"`
		TeamID             string                  `json:"teamId"`
		RegistryID         string                  `json:"registryId"`
		Quota              store.ResourceQuotaSpec `json:"quota"`
		Guardrails         *store.SpaceGuardrails  `json:"guardrails"`
		TTLDays            int                     `json:"ttlDays"`
		MaxActivePerMember int                     `json:"maxActivePerMember"`
		DefaultPreset      string                  `json:"defaultPreset"`
		DefaultTokenDays   int                     `json:"defaultTokenDays"`
		AutoSleepSchedule  string                  `json:"autoSleepSchedule"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	req.Name = strings.TrimSpace(req.Name)
	if req.Name == "" || req.ClusterID == "" {
		writeErr(w, http.StatusBadRequest, "name and clusterId are required")
		return
	}
	if isTeamLead(me) {
		managed := me.ManagedTeamIDs()
		if len(managed) == 0 {
			writeErr(w, http.StatusForbidden, "team admin must manage at least one team")
			return
		}
		req.TeamID = strings.TrimSpace(req.TeamID)
		if req.TeamID == "" {
			req.TeamID = managed[0]
		} else if !me.IsLeadOf(req.TeamID) {
			writeErr(w, http.StatusForbidden, "team admin may only create templates in teams they manage")
			return
		}
	}
	guardrails := store.DefaultSpaceGuardrails()
	if req.Guardrails != nil {
		guardrails = *req.Guardrails
	}
	if err := validateWorkloadGuardrails(guardrails); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	guardrails.EgressPolicyStatus = ""
	if req.Quota.CPULimit == "" {
		req.Quota.CPULimit = "2"
	}
	if req.Quota.MemoryLimit == "" {
		req.Quota.MemoryLimit = "4Gi"
	}
	if req.Quota.StorageLimit == "" {
		req.Quota.StorageLimit = "20Gi"
	}
	if req.Quota.MaxPods <= 0 {
		req.Quota.MaxPods = 20
	}
	if req.TTLDays <= 0 {
		req.TTLDays = 14
	}
	if req.MaxActivePerMember <= 0 {
		req.MaxActivePerMember = 2
	}
	if req.DefaultPreset == "" {
		req.DefaultPreset = "deploy"
	}
	if req.DefaultTokenDays <= 0 {
		req.DefaultTokenDays = 30
	}

	sched := strings.TrimSpace(req.AutoSleepSchedule)
	if sched != "" && !validHHMM(sched) {
		writeErr(w, http.StatusBadRequest, "autoSleepSchedule must be in HH:MM 24-hour format (e.g. 22:00)")
		return
	}
	registryID := strings.TrimSpace(req.RegistryID)
	if registryID != "" {
		releaseRegLock, err := s.lockRegistries(r.Context())
		if err != nil {
			writeOperationLockErr(w, err)
			return
		}
		defer releaseRegLock()
		if _, status, msg := s.requireExistingRegistry(r.Context(), registryID); status != 0 {
			writeErr(w, status, msg)
			return
		}
	}
	tpl := &store.SpaceTemplate{
		ID:                 "tpl-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:10],
		Name:               req.Name,
		Description:        strings.TrimSpace(req.Description),
		ClusterID:          req.ClusterID,
		TeamID:             strings.TrimSpace(req.TeamID),
		RegistryID:         registryID,
		Quota:              req.Quota,
		Guardrails:         guardrails,
		TTLDays:            req.TTLDays,
		MaxActivePerMember: req.MaxActivePerMember,
		DefaultPreset:      req.DefaultPreset,
		DefaultTokenDays:   req.DefaultTokenDays,
		AutoSleepSchedule:  sched,
	}
	if err := s.store.CreateSpaceTemplate(r.Context(), tpl); err != nil {
		writeErr(w, http.StatusConflict, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, tpl)
}

func (s *Server) handleUpdateSpaceTemplate(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin or team lead permission required")
		return
	}
	id := chi.URLParam(r, "id")
	tpl, err := s.store.GetSpaceTemplate(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "space template not found")
		return
	}
	if isTeamLead(me) && !me.IsLeadOf(tpl.TeamID) {
		writeErr(w, http.StatusForbidden, "forbidden")
		return
	}
	var req struct {
		Name               string                  `json:"name"`
		Description        string                  `json:"description"`
		ClusterID          string                  `json:"clusterId"`
		TeamID             string                  `json:"teamId"`
		RegistryID         string                  `json:"registryId"`
		Quota              store.ResourceQuotaSpec `json:"quota"`
		Guardrails         *store.SpaceGuardrails  `json:"guardrails"`
		TTLDays            int                     `json:"ttlDays"`
		MaxActivePerMember int                     `json:"maxActivePerMember"`
		DefaultPreset      string                  `json:"defaultPreset"`
		DefaultTokenDays   int                     `json:"defaultTokenDays"`
		AutoSleepSchedule  string                  `json:"autoSleepSchedule"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	req.Name = strings.TrimSpace(req.Name)
	if req.Name == "" || strings.TrimSpace(req.ClusterID) == "" {
		writeErr(w, http.StatusBadRequest, "name and clusterId are required")
		return
	}
	nextTeamID := strings.TrimSpace(req.TeamID)
	if isTeamLead(me) {
		if nextTeamID == "" {
			nextTeamID = tpl.TeamID
		}
		if !me.IsLeadOf(nextTeamID) {
			writeErr(w, http.StatusForbidden, "team admin may only update templates in teams they manage")
			return
		}
	}
	guardrails := tpl.Guardrails
	if req.Guardrails != nil {
		guardrails = *req.Guardrails
	}
	if err := validateWorkloadGuardrails(guardrails); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	guardrails.EgressPolicyStatus = ""
	if req.Quota.CPULimit == "" {
		req.Quota.CPULimit = "2"
	}
	if req.Quota.MemoryLimit == "" {
		req.Quota.MemoryLimit = "4Gi"
	}
	if req.Quota.StorageLimit == "" {
		req.Quota.StorageLimit = "20Gi"
	}
	if req.Quota.MaxPods <= 0 {
		req.Quota.MaxPods = 20
	}
	if req.TTLDays <= 0 {
		req.TTLDays = 14
	}
	if req.MaxActivePerMember <= 0 {
		req.MaxActivePerMember = 2
	}
	if req.DefaultPreset == "" {
		req.DefaultPreset = "deploy"
	}
	if req.DefaultTokenDays <= 0 {
		req.DefaultTokenDays = 30
	}
	sched := strings.TrimSpace(req.AutoSleepSchedule)
	if sched != "" && !validHHMM(sched) {
		writeErr(w, http.StatusBadRequest, "autoSleepSchedule must be in HH:MM 24-hour format (e.g. 22:00)")
		return
	}

	registryID := strings.TrimSpace(req.RegistryID)
	if registryID != "" {
		releaseRegLock, err := s.lockRegistries(r.Context())
		if err != nil {
			writeOperationLockErr(w, err)
			return
		}
		defer releaseRegLock()
		if _, status, msg := s.requireExistingRegistry(r.Context(), registryID); status != 0 {
			writeErr(w, status, msg)
			return
		}
	}

	tpl.Name = req.Name
	tpl.Description = strings.TrimSpace(req.Description)
	tpl.ClusterID = strings.TrimSpace(req.ClusterID)
	tpl.TeamID = nextTeamID
	tpl.RegistryID = registryID
	tpl.Quota = req.Quota
	tpl.Guardrails = guardrails
	tpl.TTLDays = req.TTLDays
	tpl.MaxActivePerMember = req.MaxActivePerMember
	tpl.DefaultPreset = req.DefaultPreset
	tpl.DefaultTokenDays = req.DefaultTokenDays
	tpl.AutoSleepSchedule = sched

	if err := s.store.UpdateSpaceTemplate(r.Context(), tpl); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, tpl)
}

func (s *Server) handleDeleteSpaceTemplate(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin or team lead permission required")
		return
	}
	id := chi.URLParam(r, "id")
	tpl, err := s.store.GetSpaceTemplate(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "space template not found")
		return
	}
	if isTeamLead(me) && !me.IsLeadOf(tpl.TeamID) {
		writeErr(w, http.StatusForbidden, "forbidden")
		return
	}
	if err := s.store.DeleteSpaceTemplate(r.Context(), id); err != nil {
		writeErr(w, http.StatusNotFound, "space template not found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true})
}

// --- 4. Team Invite Links & Codes ---

func (s *Server) handleListTeamInvites(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin or team lead permission required")
		return
	}
	lp := parseListPage(r, maxOptionalPageLimit)
	teamID := strings.TrimSpace(r.URL.Query().Get("teamId"))
	canSQLPage := lp.active && lp.query == ""
	if isTeamLead(me) {
		if teamID != "" && !me.IsLeadOf(teamID) {
			writeListResponse(w, []any{}, lp)
			return
		}
		if teamID == "" {
			if managed := me.ManagedTeamIDs(); len(managed) == 1 {
				teamID = managed[0]
			} else {
				canSQLPage = false
			}
		}
	}
	teams, _ := s.store.ListTeams(r.Context())
	tNames := map[string]string{}
	for _, t := range teams {
		tNames[t.ID] = t.Name
	}
	var (
		pageItems []*store.TeamInvite
		total     int
		hasMore   bool
		err       error
	)
	if canSQLPage {
		pageItems, total, err = s.store.ListTeamInvitesPage(r.Context(), teamID, lp.limit, lp.offset)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		hasMore = safeHasMore(lp.offset, len(pageItems), total)
	} else {
		items, listErr := s.store.ListTeamInvites(r.Context(), teamID)
		if listErr != nil {
			writeErr(w, http.StatusInternalServerError, listErr.Error())
			return
		}
		if isTeamLead(me) {
			scoped := make([]*store.TeamInvite, 0, len(items))
			for _, inv := range items {
				if me.IsLeadOf(inv.TeamID) {
					scoped = append(scoped, inv)
				}
			}
			items = scoped
		}
		if lp.query != "" {
			matched := make([]*store.TeamInvite, 0, len(items))
			for _, inv := range items {
				if matchesAnyFold(lp.query, inv.Code, inv.Role, inv.CreatedBy, tNames[inv.TeamID]) {
					matched = append(matched, inv)
				}
			}
			items = matched
		}
		pageItems, total, hasMore = paginateSlice(items, lp)
	}
	needSpaces := false
	for _, inv := range pageItems {
		if len(inv.SpaceIDs) > 0 {
			needSpaces = true
			break
		}
	}
	sNames := map[string]string{}
	if needSpaces {
		spaces, _ := s.store.ListSpaces(r.Context(), "", teamID)
		for _, sp := range spaces {
			sNames[sp.ID] = sp.Name
		}
	}
	pub := s.resolvePublicURL(r)
	type invView struct {
		*store.TeamInvite
		PortalURL string `json:"portalUrl"`
	}
	out := make([]invView, 0, len(pageItems))
	for _, inv := range pageItems {
		inv.TeamName = tNames[inv.TeamID]
		if len(inv.SpaceIDs) > 0 {
			names := make([]string, 0, len(inv.SpaceIDs))
			for _, sid := range inv.SpaceIDs {
				if n, ok := sNames[sid]; ok {
					names = append(names, n)
				}
			}
			inv.SpaceNames = names
		}
		out = append(out, invView{
			TeamInvite: inv,
			PortalURL:  fmt.Sprintf("%s/#/portal?invite=%s", pub, inv.Code),
		})
	}
	resp := map[string]any{"items": out, "total": total}
	if lp.active {
		resp["limit"] = lp.limit
		resp["offset"] = lp.offset
		resp["hasMore"] = hasMore
	}
	writeJSON(w, http.StatusOK, resp)
}

func normalizeInviteGrantPreset(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "readonly", "read_only", "read":
		return "readonly"
	case "edit", "debug", "full":
		return "edit"
	default:
		return "deploy"
	}
}

func (s *Server) handleCreateTeamInvite(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin or team lead permission required")
		return
	}
	var req struct {
		TeamID        string   `json:"teamId"`
		Role          string   `json:"role"` // dev | pm | qa
		SpaceIDs      []string `json:"spaceIds"`
		GrantPreset   string   `json:"grantPreset"`
		GrantTTLDays  *int     `json:"grantTtlDays"`
		MaxUses       int      `json:"maxUses"`
		ExpiresInDays int      `json:"expiresInDays"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	if isTeamLead(me) {
		managed := me.ManagedTeamIDs()
		if len(managed) == 0 {
			writeErr(w, http.StatusForbidden, "team admin must manage at least one team")
			return
		}
		req.TeamID = strings.TrimSpace(req.TeamID)
		if req.TeamID == "" {
			req.TeamID = managed[0]
		} else if !me.IsLeadOf(req.TeamID) {
			writeErr(w, http.StatusForbidden, "team admin may only create invites for teams they manage")
			return
		}
	}
	if strings.TrimSpace(req.TeamID) == "" {
		req.TeamID = "default"
	}
	tm, err := s.store.GetTeam(r.Context(), req.TeamID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "team not found")
		return
	}
	role := strings.ToLower(strings.TrimSpace(req.Role))
	if role != "dev" && role != "pm" && role != "qa" {
		role = "dev"
	}
	if req.MaxUses <= 0 {
		req.MaxUses = 50
	}

	// Validate optional bound non-production project spaces (all must belong to this team)
	cleanSpaceIDs := make([]string, 0, len(req.SpaceIDs))
	cleanSpaceNames := make([]string, 0, len(req.SpaceIDs))
	seenSpace := map[string]bool{}
	for _, rawSID := range req.SpaceIDs {
		sid := strings.TrimSpace(rawSID)
		if sid == "" || seenSpace[sid] {
			continue
		}
		seenSpace[sid] = true
		sp, err := s.store.GetSpace(r.Context(), sid)
		if err != nil {
			writeErr(w, http.StatusNotFound, fmt.Sprintf("space not found: %s", sid))
			return
		}
		if sp.TeamID != req.TeamID {
			writeErr(w, http.StatusForbidden, fmt.Sprintf("space %q does not belong to the selected team", sp.Name))
			return
		}
		if store.ProductionEnv(sp.Environment) || store.ProductionEnv(sp.ClusterEnv) {
			writeErr(w, http.StatusForbidden, fmt.Sprintf("production space %q cannot be auto-granted via invite link", sp.Name))
			return
		}
		if cl, err := s.store.GetCluster(r.Context(), sp.ClusterID); err == nil && store.ProductionEnv(cl.Env) {
			writeErr(w, http.StatusForbidden, fmt.Sprintf("space %q runs on a production cluster and cannot be auto-granted via invite link", sp.Name))
			return
		}
		cleanSpaceIDs = append(cleanSpaceIDs, sp.ID)
		cleanSpaceNames = append(cleanSpaceNames, sp.Name)
	}

	grantPreset := ""
	grantTTLDays := 0
	if len(cleanSpaceIDs) > 0 {
		grantPreset = normalizeInviteGrantPreset(req.GrantPreset)
		if req.GrantTTLDays == nil {
			grantTTLDays = 30
		} else if *req.GrantTTLDays > 0 {
			grantTTLDays = *req.GrantTTLDays
		}
	}

	var exp *time.Time
	if req.ExpiresInDays > 0 {
		t := time.Now().UTC().Add(time.Duration(req.ExpiresInDays) * 24 * time.Hour)
		exp = &t
	}
	inv := &store.TeamInvite{
		ID:           "inv-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:10],
		Code:         "kb-inv-" + ext.RandomHex(6),
		TeamID:       req.TeamID,
		TeamName:     tm.Name,
		Role:         role,
		SpaceIDs:     cleanSpaceIDs,
		SpaceNames:   cleanSpaceNames,
		GrantPreset:  grantPreset,
		GrantTTLDays: grantTTLDays,
		MaxUses:      req.MaxUses,
		ExpiresAt:    exp,
		CreatedBy:    me.Username,
	}
	if err := s.store.CreateTeamInvite(r.Context(), inv); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	pub := s.resolvePublicURL(r)
	writeJSON(w, http.StatusCreated, map[string]any{
		"invite":    inv,
		"portalUrl": fmt.Sprintf("%s/#/portal?invite=%s", pub, inv.Code),
	})
}

func (s *Server) handleDeleteTeamInvite(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin or team lead permission required")
		return
	}
	id := chi.URLParam(r, "id")
	invs, err := s.store.ListTeamInvites(r.Context(), "")
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	var target *store.TeamInvite
	for _, inv := range invs {
		if inv.ID == id {
			target = inv
			break
		}
	}
	if target == nil {
		writeErr(w, http.StatusNotFound, "invite not found")
		return
	}
	if !canViewTeam(me, target.TeamID) {
		writeErr(w, http.StatusForbidden, "cannot delete another team's invite")
		return
	}
	if err := s.store.DeleteTeamInvite(r.Context(), id); err != nil {
		writeErr(w, http.StatusNotFound, "invite not found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true})
}

// --- 5. Employee Self-Service Portal (Zero Admin Clutter · 100-Person Scale) ---

type inviteSpacePreview struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Namespace   string `json:"namespace"`
	Environment string `json:"environment"`
	ClusterName string `json:"clusterName,omitempty"`
}

func (s *Server) resolveInviteSpaces(ctx context.Context, inv *store.TeamInvite) []inviteSpacePreview {
	out := make([]inviteSpacePreview, 0, len(inv.SpaceIDs))
	if len(inv.SpaceIDs) == 0 {
		return out
	}
	clusters, _ := s.store.ListClusters(ctx)
	cNames := map[string]string{}
	cEnvs := map[string]string{}
	for _, c := range clusters {
		cNames[c.ID] = c.Name
		cEnvs[c.ID] = c.Env
	}
	for _, sid := range inv.SpaceIDs {
		sp, err := s.store.GetSpace(ctx, sid)
		if err != nil || sp == nil || sp.TeamID != inv.TeamID {
			continue
		}
		if store.ProductionEnv(sp.Environment) || store.ProductionEnv(sp.ClusterEnv) || store.ProductionEnv(cEnvs[sp.ClusterID]) {
			continue
		}
		env := sp.Environment
		if env == "" {
			env = sp.ClusterEnv
		}
		if env == "" {
			env = cEnvs[sp.ClusterID]
		}
		out = append(out, inviteSpacePreview{
			ID:          sp.ID,
			Name:        sp.Name,
			Namespace:   sp.Namespace,
			Environment: env,
			ClusterName: cNames[sp.ClusterID],
		})
	}
	return out
}

func (s *Server) issueInviteSpacesForMember(r *http.Request, member *store.Member, inv *store.TeamInvite) ([]map[string]any, []string, []string) {
	issuedPacks := make([]map[string]any, 0)
	skippedSpaces := make([]string, 0)
	warnings := make([]string, 0)
	if inv == nil || len(inv.SpaceIDs) == 0 || member == nil {
		return issuedPacks, skippedSpaces, warnings
	}

	ctx := r.Context()
	team, _ := s.store.GetTeam(ctx, inv.TeamID)
	existingTokens, _ := s.store.ListKubeconfigTokens(ctx, member.ID, "")
	now := time.Now()
	activeSpaceIDs := map[string]bool{}
	for _, tk := range existingTokens {
		if tk != nil && !tk.Revoked && !tk.ExpiredAt(now) && tk.SpaceID != "" {
			activeSpaceIDs[tk.SpaceID] = true
		}
	}

	perms := store.PermissionsFromPreset(normalizeInviteGrantPreset(inv.GrantPreset))
	for _, sid := range inv.SpaceIDs {
		sp, err := s.store.GetSpace(ctx, sid)
		if err != nil || sp == nil {
			warnings = append(warnings, fmt.Sprintf("space %s no longer exists", sid))
			continue
		}
		if sp.TeamID != inv.TeamID {
			warnings = append(warnings, fmt.Sprintf("space %s is not in this team", sp.Name))
			continue
		}
		if store.ProductionEnv(sp.Environment) || store.ProductionEnv(sp.ClusterEnv) {
			warnings = append(warnings, fmt.Sprintf("space %s is production and cannot be auto-granted", sp.Name))
			continue
		}
		if activeSpaceIDs[sp.ID] {
			skippedSpaces = append(skippedSpaces, sp.Name)
			continue
		}
		cluster, err := s.store.GetCluster(ctx, sp.ClusterID)
		if err != nil || cluster == nil {
			warnings = append(warnings, fmt.Sprintf("cluster for space %s not found", sp.Name))
			continue
		}
		if store.ProductionEnv(cluster.Env) {
			warnings = append(warnings, fmt.Sprintf("space %s runs on a production cluster", sp.Name))
			continue
		}
		if err := s.k8sMgr.EnsureSpaceNamespace(ctx, cluster, sp); err != nil {
			warnings = append(warnings, fmt.Sprintf("could not prepare namespace for %s: %v", sp.Name, err))
			continue
		}
		tokName := k8s.SanitizeName("invite-" + sp.Namespace)
		if tokName == "" {
			tokName = fmt.Sprintf("invite-%s", time.Now().Format("0102-1504"))
		}
		pack, err := s.issueAccessPackForMember(r, member, team, cluster, sp, perms, tokName, inv.GrantTTLDays, nil)
		if err != nil {
			warnings = append(warnings, fmt.Sprintf("could not issue access pack for %s: %v", sp.Name, err))
			continue
		}
		issuedPacks = append(issuedPacks, pack)
		activeSpaceIDs[sp.ID] = true
	}
	return issuedPacks, skippedSpaces, warnings
}

func (s *Server) handlePortalPreviewInvite(w http.ResponseWriter, r *http.Request) {
	code := strings.TrimSpace(chi.URLParam(r, "code"))
	inv, err := s.store.GetTeamInviteByCode(r.Context(), code)
	if err != nil || inv.Revoked {
		writeErr(w, http.StatusNotFound, "invite code not found or revoked")
		return
	}
	expired := inv.ExpiresAt != nil && time.Now().UTC().After(*inv.ExpiresAt)
	exhausted := inv.MaxUses > 0 && inv.UsedCount >= inv.MaxUses
	team, _ := s.store.GetTeam(r.Context(), inv.TeamID)
	teamName := inv.TeamID
	if team != nil {
		teamName = team.Name
	}
	tpls, _ := s.store.ListSpaceTemplates(r.Context(), inv.TeamID)
	boundSpaces := s.resolveInviteSpaces(r.Context(), inv)
	kit := openapi.ResolveTeamAIKit(r.Context(), s.store, inv.TeamID, teamName)
	kitSummary := kit.Summary()
	writeJSON(w, http.StatusOK, map[string]any{
		"code":          inv.Code,
		"teamId":        inv.TeamID,
		"teamName":      teamName,
		"role":          inv.Role,
		"valid":         !expired && !exhausted && !inv.Revoked,
		"expired":       expired,
		"exhausted":     exhausted,
		"templateCount": len(tpls),
		"spaces":        boundSpaces,
		"grantPreset":   inv.GrantPreset,
		"grantTtlDays":  inv.GrantTTLDays,
		"skillCount":    kitSummary.SkillCount,
		"mcpCount":      kitSummary.MCPCount,
	})
}

func (s *Server) handlePortalJoin(w http.ResponseWriter, r *http.Request) {
	var req struct {
		InviteCode  string `json:"inviteCode"`
		Username    string `json:"username"`
		DisplayName string `json:"displayName"`
		Password    string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	code := strings.TrimSpace(req.InviteCode)
	username := strings.ToLower(strings.TrimSpace(req.Username))
	if code == "" || username == "" {
		writeErr(w, http.StatusBadRequest, "inviteCode and username are required")
		return
	}
	inv, err := s.store.GetTeamInviteByCode(r.Context(), code)
	if err != nil || inv.Revoked {
		writeErr(w, http.StatusNotFound, "invite code is invalid or revoked")
		return
	}
	if inv.ExpiresAt != nil && time.Now().UTC().After(*inv.ExpiresAt) {
		writeErr(w, http.StatusGone, "invite code has expired")
		return
	}
	if inv.MaxUses > 0 && inv.UsedCount >= inv.MaxUses {
		writeErr(w, http.StatusGone, "invite code has reached its usage limit")
		return
	}

	var member *store.Member
	consumed := false
	if existing, err := s.store.GetMemberByUsername(r.Context(), username); err == nil {
		if existing.Disabled {
			writeErr(w, http.StatusForbidden, "this member account has been disabled/offboarded")
			return
		}
		if !existing.CanLogin {
			writeErr(w, http.StatusForbidden, "login is disabled for this account; contact your team administrator")
			return
		}
		if existing.PasswordHash == "" {
			writeErr(w, http.StatusConflict, "username already exists without a password; ask your administrator to set a password or sign in via SSO")
			return
		}
		if req.Password == "" {
			writeErr(w, http.StatusUnauthorized, "username already registered; please enter your password")
			return
		}
		if err := bcrypt.CompareHashAndPassword([]byte(existing.PasswordHash), []byte(req.Password)); err != nil {
			writeErr(w, http.StatusUnauthorized, "username already exists with a different password")
			return
		}
		existing.NormalizeMemberships()
		if existing.Role != "admin" && existing.Role != "ops" && !existing.HasTeam(inv.TeamID) {
			existing.Memberships = append(existing.Memberships, store.TeamMembership{TeamID: inv.TeamID, Role: inv.Role})
			if err := s.store.UpdateMember(r.Context(), existing); err != nil {
				writeErr(w, http.StatusInternalServerError, fmt.Sprintf("add team membership failed: %v", err))
				return
			}
			consumed = true
		}
		member = existing
	} else {
		if len(req.Password) > 0 && len(req.Password) < 6 {
			writeErr(w, http.StatusBadRequest, "password must be at least 6 characters")
			return
		}
		passHash := ""
		if req.Password != "" {
			passHash, err = ext.HashPassword(req.Password)
			if err != nil {
				writeErr(w, http.StatusInternalServerError, err.Error())
				return
			}
		}
		display := strings.TrimSpace(req.DisplayName)
		if display == "" {
			display = username
		}
		member = &store.Member{
			ID:           uuid.NewString(),
			Username:     username,
			DisplayName:  display,
			TeamID:       inv.TeamID,
			Role:         inv.Role, // strictly dev | pm | qa, never admin!
			CanLogin:     true,     // allows portal session login (admin routes still enforce isAdminOrOps!)
			PasswordHash: passHash,
		}
		if err := s.store.CreateMember(r.Context(), member); err != nil {
			writeErr(w, http.StatusConflict, fmt.Sprintf("join team failed: %v", err))
			return
		}
		consumed = true
	}

	// Auto-issue real-name AI Access Packs for any bound non-production project spaces
	issuedPacks, skippedSpaces, warnings := s.issueInviteSpacesForMember(r, member, inv)
	if consumed || len(issuedPacks) > 0 {
		inv.UsedCount++
		_ = s.store.UpdateTeamInvite(r.Context(), inv)
	}

	// Issue portal session token directly
	rawSess := "kbsess_" + ext.RandomHex(24)
	if err := s.store.CreateSession(r.Context(), ext.HashToken(rawSess), member.ID, time.Now().UTC().Add(7*24*time.Hour)); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name:     "kb_session",
		Value:    rawSess,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   7 * 24 * 3600,
	})
	member.NormalizeMemberships()
	team, _ := s.store.GetTeam(r.Context(), inv.TeamID)
	if team == nil {
		team, _ = s.store.GetTeam(r.Context(), member.TeamID)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"token": rawSess,
		"user": &ext.Identity{
			UserID:      member.ID,
			Username:    member.Username,
			DisplayName: member.DisplayName,
			TeamID:      member.TeamID,
			Role:        member.Role,
			Memberships: member.Memberships,
		},
		"team":          team,
		"issuedPacks":   issuedPacks,
		"skippedSpaces": skippedSpaces,
		"warnings":      warnings,
	})
}

// handlePortalAcceptInvite lets an already signed-in member accept a team/project invite link
// to join an additional team and/or claim real-name AI Access Packs for newly bound spaces.
func (s *Server) handlePortalAcceptInvite(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if me == nil || me.UserID == "" {
		writeErr(w, http.StatusUnauthorized, "authentication required")
		return
	}
	var req struct {
		InviteCode string `json:"inviteCode"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	code := strings.TrimSpace(req.InviteCode)
	if code == "" {
		writeErr(w, http.StatusBadRequest, "inviteCode is required")
		return
	}
	inv, err := s.store.GetTeamInviteByCode(r.Context(), code)
	if err != nil || inv.Revoked {
		writeErr(w, http.StatusNotFound, "invite code is invalid or revoked")
		return
	}
	if inv.ExpiresAt != nil && time.Now().UTC().After(*inv.ExpiresAt) {
		writeErr(w, http.StatusGone, "invite code has expired")
		return
	}
	if inv.MaxUses > 0 && inv.UsedCount >= inv.MaxUses {
		writeErr(w, http.StatusGone, "invite code has reached its usage limit")
		return
	}

	member, err := s.store.GetMemberByID(r.Context(), me.UserID)
	if err != nil || member == nil {
		writeErr(w, http.StatusNotFound, "member account not found")
		return
	}
	if member.Disabled {
		writeErr(w, http.StatusForbidden, "this member account has been disabled/offboarded")
		return
	}

	member.NormalizeMemberships()
	addedTeam := false
	if member.Role != "admin" && member.Role != "ops" && !member.HasTeam(inv.TeamID) {
		member.Memberships = append(member.Memberships, store.TeamMembership{TeamID: inv.TeamID, Role: inv.Role})
		if err := s.store.UpdateMember(r.Context(), member); err != nil {
			writeErr(w, http.StatusInternalServerError, fmt.Sprintf("add team membership failed: %v", err))
			return
		}
		addedTeam = true
	}

	issuedPacks, skippedSpaces, warnings := s.issueInviteSpacesForMember(r, member, inv)
	if addedTeam || len(issuedPacks) > 0 {
		inv.UsedCount++
		_ = s.store.UpdateTeamInvite(r.Context(), inv)
	}

	member.NormalizeMemberships()
	team, _ := s.store.GetTeam(r.Context(), inv.TeamID)
	writeJSON(w, http.StatusOK, map[string]any{
		"addedTeam": addedTeam,
		"team":      team,
		"user": &ext.Identity{
			UserID:      member.ID,
			Username:    member.Username,
			DisplayName: member.DisplayName,
			TeamID:      member.TeamID,
			Role:        member.Role,
			Memberships: member.Memberships,
		},
		"issuedPacks":   issuedPacks,
		"skippedSpaces": skippedSpaces,
		"warnings":      warnings,
	})
}

func (s *Server) handlePortalMe(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	allTeams, _ := s.store.ListTeams(r.Context())
	teamByID := map[string]*store.Team{}
	myTeams := make([]*store.Team, 0)
	for _, tm := range allTeams {
		teamByID[tm.ID] = tm
		if isGlobalAdmin(me) || me.HasTeam(tm.ID) {
			myTeams = append(myTeams, tm)
		}
	}
	team := teamByID[me.TeamID]
	if team == nil && len(myTeams) > 0 {
		team = myTeams[0]
	}

	allTpls, _ := s.store.ListSpaceTemplates(r.Context(), "")
	tpls := make([]*store.SpaceTemplate, 0)
	for _, tpl := range allTpls {
		if tpl.TeamID == "" || isGlobalAdmin(me) || me.HasTeam(tpl.TeamID) {
			tpls = append(tpls, tpl)
		}
	}
	clusters, _ := s.store.ListClusters(r.Context())
	cNames := map[string]string{}
	for _, c := range clusters {
		cNames[c.ID] = c.Name
	}
	for _, tpl := range tpls {
		tpl.ClusterName = cNames[tpl.ClusterID]
	}

	myTokens, _ := s.store.ListKubeconfigTokens(r.Context(), me.UserID, "")
	if myTokens == nil {
		myTokens = []*store.KubeconfigToken{}
	}
	now := time.Now().UTC()
	authorizedSpaces := map[string]bool{}
	for _, tk := range myTokens {
		if !tk.Revoked && !tk.ExpiredAt(now) && tk.SpaceID != "" {
			authorizedSpaces[tk.SpaceID] = true
		}
	}

	rawSpaces, _ := s.store.ListSpaces(r.Context(), "", "")
	allSpaces := make([]*store.Space, 0)
	mySpaces := make([]*store.Space, 0)
	for _, sp := range rawSpaces {
		if !isGlobalAdmin(me) && !me.HasTeam(sp.TeamID) && !authorizedSpaces[sp.ID] && sp.OwnerMemberID != me.UserID {
			continue
		}
		if tm := teamByID[sp.TeamID]; tm != nil {
			sp.TeamName = tm.Name
		}
		sp.ClusterName = cNames[sp.ClusterID]
		allSpaces = append(allSpaces, sp)
		if sp.OwnerMemberID == me.UserID || sp.OwnerUsername == me.Username || authorizedSpaces[sp.ID] {
			mySpaces = append(mySpaces, sp)
		}
	}

	teamLeads := make([]map[string]string, 0)
	seenLead := map[string]bool{}
	myTeamIDs := make([]string, 0, len(myTeams))
	for _, tm := range myTeams {
		if tm != nil && tm.ID != "" {
			myTeamIDs = append(myTeamIDs, tm.ID)
		}
	}
	var candidateMembers []*store.Member
	if isGlobalAdmin(me) {
		candidateMembers, _ = s.store.ListMembers(r.Context(), "")
	} else if len(myTeamIDs) > 0 {
		candidateMembers, _ = s.store.ListMembersByTeamIDs(r.Context(), myTeamIDs)
	}
	for _, m := range candidateMembers {
		if m.Disabled || seenLead[m.ID] {
			continue
		}
		for _, tm := range myTeams {
			if m.IsLeadOf(tm.ID) {
				seenLead[m.ID] = true
				teamLeads = append(teamLeads, map[string]string{
					"id":          m.ID,
					"username":    m.Username,
					"displayName": m.DisplayName,
					"teamId":      tm.ID,
					"teamName":    tm.Name,
				})
				break
			}
		}
	}

	// Lightweight read-only review/preview releases for QA / PM roles (and anyone on the team).
	type reviewReleaseView struct {
		TrackID      string   `json:"trackId"`
		TrackName    string   `json:"trackName"`
		ReleaseID    string   `json:"releaseId"`
		Version      string   `json:"version"`
		Stage        string   `json:"stage"` // test | prod
		SpaceID      string   `json:"spaceId"`
		SpaceName    string   `json:"spaceName"`
		Namespace    string   `json:"namespace"`
		TestStatus   string   `json:"testStatus,omitempty"`
		TestVerified bool     `json:"testVerified"`
		ProdStatus   string   `json:"prodStatus,omitempty"`
		Notes        string   `json:"notes,omitempty"`
		AccessURLs   []string `json:"accessUrls"`
		UpdatedAt    string   `json:"updatedAt"`
	}
	spaceByID := map[string]*store.Space{}
	for _, sp := range allSpaces {
		spaceByID[sp.ID] = sp
	}

	trackFilterTeam := ""
	if !isGlobalAdmin(me) && len(myTeamIDs) == 1 {
		trackFilterTeam = myTeamIDs[0]
	}
	var visibleTracks []*store.ReleaseTrack
	if isGlobalAdmin(me) || len(myTeamIDs) > 0 {
		if tracks, err := s.store.ListReleaseTracks(r.Context(), trackFilterTeam); err == nil {
			for _, tr := range tracks {
				if !isGlobalAdmin(me) && !me.HasTeam(tr.TeamID) {
					continue
				}
				visibleTracks = append(visibleTracks, tr)
			}
		}
	}

	reviewSpaceIDs := make([]string, 0, len(visibleTracks)*2)
	visibleTrackIDs := make([]string, 0, len(visibleTracks))
	for _, tr := range visibleTracks {
		visibleTrackIDs = append(visibleTrackIDs, tr.ID)
		if tr.TestSpaceID != "" && spaceByID[tr.TestSpaceID] != nil {
			reviewSpaceIDs = append(reviewSpaceIDs, tr.TestSpaceID)
		}
		if tr.ProdSpaceID != "" && spaceByID[tr.ProdSpaceID] != nil {
			reviewSpaceIDs = append(reviewSpaceIDs, tr.ProdSpaceID)
		}
	}

	routeURLs := map[string][]string{}
	if len(reviewSpaceIDs) > 0 {
		if reqs, err := s.store.ListResourceRequestsFiltered(r.Context(), "", "", "approved", "", nil, reviewSpaceIDs); err == nil {
			seenURL := map[string]map[string]bool{}
			for _, rq := range reqs {
				if rq.Type != "route" || rq.AccessURL == "" || rq.SpaceID == "" {
					continue
				}
				if seenURL[rq.SpaceID] == nil {
					seenURL[rq.SpaceID] = map[string]bool{}
				}
				if !seenURL[rq.SpaceID][rq.AccessURL] {
					seenURL[rq.SpaceID][rq.AccessURL] = true
					routeURLs[rq.SpaceID] = append(routeURLs[rq.SpaceID], rq.AccessURL)
				}
			}
		}
	}

	relsByTrack := make(map[string][]*store.AppRelease, len(visibleTrackIDs))
	if len(visibleTrackIDs) > 0 {
		if allRels, err := s.store.ListAppReleasesByTrackIDs(r.Context(), visibleTrackIDs); err == nil {
			for _, rel := range allRels {
				if rel != nil {
					relsByTrack[rel.TrackID] = append(relsByTrack[rel.TrackID], rel)
				}
			}
		}
	}

	reviewReleases := make([]reviewReleaseView, 0)
	for _, tr := range visibleTracks {
		for _, rel := range relsByTrack[tr.ID] {
			if rel.TestStatus == "deployed" || rel.TestStatus == "verified" {
				if sp := spaceByID[tr.TestSpaceID]; sp != nil {
					urls := routeURLs[sp.ID]
					if urls == nil {
						urls = []string{}
					}
					reviewReleases = append(reviewReleases, reviewReleaseView{
						TrackID:      tr.ID,
						TrackName:    tr.Name,
						ReleaseID:    rel.ID,
						Version:      rel.Version,
						Stage:        "test",
						SpaceID:      sp.ID,
						SpaceName:    sp.Name,
						Namespace:    sp.Namespace,
						TestStatus:   rel.TestStatus,
						TestVerified: rel.TestVerifiedAt != nil,
						ProdStatus:   rel.ProdStatus,
						Notes:        rel.Notes,
						AccessURLs:   urls,
						UpdatedAt:    rel.UpdatedAt.Format(time.RFC3339),
					})
				}
			}
			if rel.ProdStatus == "deployed" {
				if sp := spaceByID[tr.ProdSpaceID]; sp != nil {
					urls := routeURLs[sp.ID]
					if urls == nil {
						urls = []string{}
					}
					reviewReleases = append(reviewReleases, reviewReleaseView{
						TrackID:      tr.ID,
						TrackName:    tr.Name,
						ReleaseID:    rel.ID,
						Version:      rel.Version,
						Stage:        "prod",
						SpaceID:      sp.ID,
						SpaceName:    sp.Name,
						Namespace:    sp.Namespace,
						TestStatus:   rel.TestStatus,
						TestVerified: rel.TestVerifiedAt != nil,
						ProdStatus:   rel.ProdStatus,
						Notes:        rel.Notes,
						AccessURLs:   urls,
						UpdatedAt:    rel.UpdatedAt.Format(time.RFC3339),
					})
				}
			}
		}
	}

	pub := s.resolvePublicURL(r)
	writeJSON(w, http.StatusOK, map[string]any{
		"user":           me,
		"team":           team,
		"teams":          myTeams,
		"templates":      tpls,
		"mySpaces":       mySpaces,
		"myTokens":       myTokens,
		"teamLeads":      teamLeads,
		"reviewReleases": reviewReleases,
		"publicUrl":      pub,
		"openApiUrl":     pub + "/openapi/v1",
		"mcpUrl":         pub + "/mcp",
	})
}

func (s *Server) canReadPortalSpace(ctx context.Context, me *ext.Identity, sp *store.Space) bool {
	if me == nil || sp == nil {
		return false
	}
	if canViewTeam(me, sp.TeamID) {
		return true
	}
	if me.UserID != "" && sp.OwnerMemberID == me.UserID {
		return true
	}
	if me.Username != "" && sp.OwnerUsername == me.Username && (len(me.AccessibleTeamIDs()) == 0 || me.HasTeam(sp.TeamID)) {
		return true
	}
	if me.UserID == "" {
		return false
	}
	tokens, err := s.store.ListKubeconfigTokens(ctx, me.UserID, "")
	if err != nil {
		return false
	}
	now := time.Now()
	for _, tk := range tokens {
		if tk.Revoked {
			continue
		}
		if tk.ExpiresAt != nil && !tk.ExpiresAt.After(now) {
			continue
		}
		if store.GrantMatchesSpace(tk, sp) {
			return true
		}
	}
	return false
}

func (s *Server) handlePortalSpaceOverview(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	spaceID := chi.URLParam(r, "id")
	sp, err := s.store.GetSpace(r.Context(), spaceID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "space not found")
		return
	}
	if !s.canReadPortalSpace(r.Context(), me, sp) {
		writeErr(w, http.StatusForbidden, "space access denied")
		return
	}
	c, _ := s.store.GetCluster(r.Context(), sp.ClusterID)
	if c != nil {
		sp.ClusterName = c.Name
	}

	resources := make([]k8s.ResourceItem, 0)
	clusterErr := ""
	if s.k8sMgr != nil && c != nil {
		attrs, _ := s.store.ListResourceAttributions(r.Context(), c.ID, sp.Namespace, "")
		if items, err := s.k8sMgr.ListResources(r.Context(), c, sp.Namespace, attrs); err == nil {
			resources = items
		} else {
			clusterErr = err.Error()
		}
	}

	reqs, err := s.store.ListResourceRequests(r.Context(), "", sp.ID, "")
	if err != nil || reqs == nil {
		reqs = []*store.ResourceRequest{}
	}
	accessURLs := make([]string, 0)
	seenURL := map[string]bool{}
	for _, rq := range reqs {
		if rq.Type == "route" && rq.Status == "approved" && rq.AccessURL != "" && !seenURL[rq.AccessURL] {
			seenURL[rq.AccessURL] = true
			accessURLs = append(accessURLs, rq.AccessURL)
		}
	}

	blockedEvents, err := s.store.ListAuditEvents(r.Context(), store.AuditFilter{
		SpaceID:    sp.ID,
		OnlyDenied: true,
		Limit:      15,
	})
	if err != nil {
		blockedEvents = nil
	}
	blockedEvents = store.SanitizeAuditEvents(blockedEvents)
	recentEvents, err := s.store.ListAuditEvents(r.Context(), store.AuditFilter{
		SpaceID: sp.ID,
		Limit:   15,
	})
	if err != nil {
		recentEvents = nil
	}
	recentEvents = store.SanitizeAuditEvents(recentEvents)

	writeJSON(w, http.StatusOK, map[string]any{
		"space":         sp,
		"resources":     resources,
		"clusterError":  clusterErr,
		"accessUrls":    accessURLs,
		"requests":      reqs,
		"blockedEvents": blockedEvents,
		"recentEvents":  recentEvents,
	})
}

func (s *Server) handlePortalPodLogs(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	spaceID := chi.URLParam(r, "id")
	sp, err := s.store.GetSpace(r.Context(), spaceID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "space not found")
		return
	}
	if !s.canReadPortalSpace(r.Context(), me, sp) {
		writeErr(w, http.StatusForbidden, "log access denied")
		return
	}
	if s.k8sMgr == nil {
		writeErr(w, http.StatusServiceUnavailable, "cluster manager unavailable")
		return
	}
	c, err := s.store.GetCluster(r.Context(), sp.ClusterID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	pod := chi.URLParam(r, "pod")
	container := r.URL.Query().Get("container")
	tail, _ := strconv.ParseInt(r.URL.Query().Get("tail"), 10, 64)
	if tail <= 0 {
		tail = 200
	} else if tail > 500 {
		tail = 500
	}
	logs, err := s.k8sMgr.GetPodLogs(r.Context(), c, sp.Namespace, pod, container, tail)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"logs": logs})
}

func (s *Server) handlePortalVendSpace(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	var req struct {
		TemplateID  string `json:"templateId"`
		Name        string `json:"name"`
		Description string `json:"description"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	req.Name = strings.TrimSpace(req.Name)
	if req.TemplateID == "" || req.Name == "" {
		writeErr(w, http.StatusBadRequest, "templateId and name are required")
		return
	}
	tpl, err := s.store.GetSpaceTemplate(r.Context(), req.TemplateID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "space template not found")
		return
	}
	if tpl.TeamID != "" && !me.HasTeam(tpl.TeamID) && !isGlobalAdmin(me) {
		writeErr(w, http.StatusForbidden, "this template is restricted to another team")
		return
	}
	targetTeamID := tpl.TeamID
	if targetTeamID == "" {
		targetTeamID = me.TeamID
	}

	// Enforce MaxActivePerMember guardrail (only active self-service sandboxes)!
	if tpl.MaxActivePerMember > 0 {
		teamSpaces, _ := s.store.ListSpaces(r.Context(), "", targetTeamID)
		now := time.Now().UTC()
		activeMine := 0
		for _, sp := range teamSpaces {
			if sp.OwnerMemberID != me.UserID {
				continue
			}
			if sp.Annotations == nil || sp.Annotations["kubeberth.io/self-service"] != "true" {
				continue
			}
			if sp.TTLExpiresAt != nil && !sp.TTLExpiresAt.After(now) {
				continue
			}
			activeMine++
		}
		if activeMine >= tpl.MaxActivePerMember {
			writeErr(w, http.StatusTooManyRequests, fmt.Sprintf("quota reached: each member can own at most %d active self-service sandboxes under template %q (currently %d)", tpl.MaxActivePerMember, tpl.Name, activeMine))
			return
		}
	}

	cluster, err := s.store.GetCluster(r.Context(), tpl.ClusterID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "target cluster not found")
		return
	}
	if store.ProductionEnv(cluster.Env) {
		writeErr(w, 403, "self-service environments require a non-production cluster")
		return
	}
	member, err := s.store.GetMemberByID(r.Context(), me.UserID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "member not found")
		return
	}
	team, _ := s.store.GetTeam(r.Context(), targetTeamID)
	teamName := ""
	if team != nil {
		teamName = team.Name
	}

	nsName := k8s.SanitizeName(fmt.Sprintf("%s-%s", me.Username, req.Name))
	if len(nsName) > 48 {
		nsName = strings.TrimRight(nsName[:48], "-")
	}
	if nsName == "" {
		nsName = "dev-" + ext.RandomHex(4)
	}

	var ttlExp *time.Time
	if tpl.TTLDays > 0 {
		t := time.Now().UTC().Add(time.Duration(tpl.TTLDays) * 24 * time.Hour)
		ttlExp = &t
	}

	tplRegistryID := strings.TrimSpace(tpl.RegistryID)
	regURL := ""
	var regObj *store.RegistryConfig
	if tplRegistryID != "" {
		releaseRegLock, err := s.lockRegistries(r.Context())
		if err != nil {
			writeOperationLockErr(w, err)
			return
		}
		defer releaseRegLock()
		rObj, status, msg := s.requireExistingRegistry(r.Context(), tplRegistryID)
		if status != 0 {
			writeErr(w, status, msg)
			return
		}
		regObj = rObj
		regURL = strings.TrimRight(regObj.URL, "/")
		if regObj.NamespacePrefix != "" {
			regURL += "/" + strings.Trim(regObj.NamespacePrefix, "/")
		}
	}

	spaceEnv := strings.ToLower(strings.TrimSpace(cluster.Env))
	if spaceEnv == "" || store.ProductionEnv(spaceEnv) {
		spaceEnv = "dev"
	}

	sp := &store.Space{
		ID:                uuid.NewString(),
		ClusterID:         cluster.ID,
		ClusterName:       cluster.Name,
		ClusterEnv:        cluster.Env,
		Environment:       spaceEnv,
		TeamID:            targetTeamID,
		TeamName:          teamName,
		Name:              req.Name,
		Namespace:         nsName,
		Description:       strings.TrimSpace(req.Description),
		RegistryID:        tpl.RegistryID,
		RegistryURL:       regURL,
		Quota:             tpl.Quota,
		Guardrails:        tpl.Guardrails,
		StrictGuardrails:  tpl.Guardrails.BlockDirectPVC || tpl.Guardrails.BlockDirectExposure || tpl.Guardrails.BlockHostPath,
		AutoSleepSchedule: tpl.AutoSleepSchedule,
		TTLExpiresAt:      ttlExp,
		OwnerMemberID:     member.ID,
		OwnerUsername:     member.Username,
		Annotations: map[string]string{
			"kubeberth.io/template-id":   tpl.ID,
			"kubeberth.io/template-name": tpl.Name,
			"kubeberth.io/self-service":  "true",
		},
	}

	if err := validateWorkloadGuardrails(sp.Guardrails); err != nil {
		writeErr(w, http.StatusBadRequest, "template has invalid workload rules; ask an administrator to update it")
		return
	}
	if err := s.checkTeamQuotaBudget(r.Context(), sp.TeamID, "", sp.Quota); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	sp.Guardrails.EgressPolicyStatus = ""
	if err := s.k8sMgr.EnsureSpaceNamespace(r.Context(), cluster, sp); err != nil {
		writeErr(w, http.StatusBadGateway, fmt.Sprintf("provision sandbox namespace: %v", err))
		return
	}
	if err := s.store.CreateSpace(r.Context(), sp); err != nil {
		// Append short random suffix on namespace collision
		sp.Namespace = nsName + "-" + ext.RandomHex(2)
		if err := s.k8sMgr.EnsureSpaceNamespace(r.Context(), cluster, sp); err != nil {
			writeErr(w, http.StatusBadGateway, "provision sandbox namespace failed; retry sandbox creation")
			return
		}
		if err2 := s.store.CreateSpace(r.Context(), sp); err2 != nil {
			writeErr(w, http.StatusConflict, fmt.Sprintf("create sandbox space failed: %v", err2))
			return
		}
	}
	if sp.Guardrails.RestrictEgress {
		if err := s.persistSpaceEgress(r.Context(), cluster, sp); err != nil {
			writeErr(w, http.StatusBadGateway, err.Error())
			return
		}
	}
	// Sync imagePullSecret AFTER namespace is guaranteed to exist!
	if regObj != nil && regObj.Username != "" && regObj.Password != "" {
		if sn, err := s.k8sMgr.EnsureRegistryPullSecret(r.Context(), cluster, sp.Namespace, regURL, regObj.Username, regObj.Password); err == nil {
			sp.RegistrySecret = sn
			_ = s.store.UpdateSpace(r.Context(), sp)
		}
	}

	// Auto-issue AI Access Pack (kubeconfig + SKILL.md + MCP config) with isolated per-token RBAC!
	perms := store.PermissionsFromPreset(tpl.DefaultPreset)

	pack, err := s.issueAccessPackForMember(r, member, team, cluster, sp, perms, "self-"+sp.Name, tpl.DefaultTokenDays, nil)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	pack["space"] = sp
	writeJSON(w, http.StatusCreated, pack)
}

func (s *Server) handlePortalRenewToken(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	id := chi.URLParam(r, "id")
	oldTok, err := s.store.GetKubeconfigToken(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "token not found")
		return
	}
	if oldTok.MemberID != me.UserID && !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "you can only renew your own tokens")
		return
	}
	member, err := s.store.GetMemberByID(r.Context(), oldTok.MemberID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "member not found")
		return
	}
	sp, err := s.store.GetSpace(r.Context(), oldTok.SpaceID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "space not found")
		return
	}
	if oldTok.Revoked || !store.GrantMatchesSpace(oldTok, sp) || oldTok.ExpiredAt(time.Now()) {
		writeErr(w, 403, "grant expired, revoked or moved; ask an administrator for a fresh grant")
		return
	}
	if !s.checkGrant(w, r, sp, member, oldTok.Permissions) {
		return
	}
	cluster, err := s.store.GetCluster(r.Context(), sp.ClusterID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "cluster not found")
		return
	}
	team, _ := s.store.GetTeam(r.Context(), sp.TeamID)

	pack, err := s.issueAccessPackForMember(r, member, team, cluster, sp, oldTok.Permissions, oldTok.Name+"-renewed", 30, oldTok)
	writeAccessPack(w, pack, err)
}

func writeAccessPack(w http.ResponseWriter, pack map[string]any, err error) {
	if err == store.ErrConflict {
		writeErr(w, 409, "the original grant changed; reload before issuing another pack")
		return
	}
	if err != nil {
		writeErr(w, 503, "access pack not confirmed; review grants and namespace permissions before retrying")
		return
	}
	writeJSON(w, http.StatusCreated, pack)
}

func (s *Server) cleanupGrantRBAC(parent context.Context, token *store.KubeconfigToken) bool {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(parent), 5*time.Second)
	defer cancel()
	cl, err := s.store.GetCluster(ctx, token.ClusterID)
	return err == nil && cl != nil && s.k8sMgr.DeleteTokenSpaceRBAC(ctx, cl, token.Namespace, token.ID) == nil
}

// issueAccessPackForMember is a shared helper creating a fresh KubeconfigToken + SKILL.md + ZIP Access Pack.
func (s *Server) issueAccessPackForMember(
	r *http.Request,
	member *store.Member,
	team *store.Team,
	cluster *store.Cluster,
	space *store.Space,
	perms store.Permissions,
	name string,
	expiresInDays int,
	replaces *store.KubeconfigToken,
) (map[string]any, error) {
	teamName := ""
	if team != nil {
		teamName = team.Name
	}
	rawToken := "kbtok_" + ext.RandomHex(24)
	var exp *time.Time
	if expiresInDays > 0 {
		t := time.Now().UTC().Add(time.Duration(expiresInDays) * 24 * time.Hour)
		exp = &t
	}
	tokTeamID := space.TeamID
	if tokTeamID == "" {
		tokTeamID = member.TeamID
	}
	tok := &store.KubeconfigToken{
		ID:          uuid.NewString(),
		Name:        name,
		MemberID:    member.ID,
		Username:    member.Username,
		DisplayName: member.DisplayName,
		TeamID:      tokTeamID,
		TeamName:    teamName,
		ClusterID:   cluster.ID,
		ClusterName: cluster.Name,
		SpaceID:     space.ID,
		SpaceName:   space.Name,
		Namespace:   space.Namespace,
		Permissions: perms,
		TokenHash:   ext.HashToken(rawToken),
		TokenPrefix: rawToken[:14] + "...",
		ExpiresAt:   exp,
	}
	publicURL := s.resolvePublicURL(r)
	kubeconfigYAML, err := k8s.RenderUserKubeconfig(publicURL, cluster.ID, cluster.Name, space.Namespace, member.Username, rawToken, s.cfg.AccessPackCA)
	if err != nil {
		return nil, err
	}
	var pluginTools []store.PluginAITool
	if plugins, err := s.store.ListPlugins(r.Context(), ""); err == nil {
		for _, p := range plugins {
			if p.Enabled && len(p.AITools) > 0 {
				pluginTools = append(pluginTools, p.AITools...)
			}
		}
	}
	if installs, err := s.store.ListMarketInstalls(r.Context(), ""); err == nil {
		pluginTools = append(pluginTools, helm.CollectInstalledAITools(installs, space.ID)...)
	}
	vaultSecrets, _ := s.k8sMgr.ListVaultSecrets(r.Context(), cluster, space.Namespace)
	teamKit := openapi.ResolveTeamAIKit(r.Context(), s.store, tokTeamID, teamName)
	skillCtx := openapi.SkillContext{
		Cluster:                cluster,
		Team:                   team,
		Space:                  space,
		Member:                 member,
		Permissions:            perms,
		VaultSecrets:           vaultSecrets,
		PluginTools:            pluginTools,
		TeamCustomInstructions: teamKit.CustomInstructions,
		BundledSkills:          teamKit.Skills,
		BundledMCPs:            teamKit.MCPs,
	}
	skillZH := openapi.RenderSkillMarkdown(skillCtx, "zh")
	skillEN := openapi.RenderSkillMarkdown(skillCtx, "en")
	zipBytes, err := openapi.BuildTeamAIKitPackZip(openapi.TeamPackOptions{
		SpaceName:      space.Name,
		Namespace:      space.Namespace,
		PublicURL:      publicURL,
		KubeconfigYAML: kubeconfigYAML,
		SkillZH:        skillZH,
		SkillEN:        skillEN,
		Kit:            teamKit,
	})
	if err != nil {
		return nil, fmt.Errorf("could not assemble access pack")
	}
	if !store.GrantMemberActive(r.Context(), s.store, tok) {
		return nil, store.ErrConflict
	}
	if replaces != nil && k8s.ImpersonateTokenPrincipal(member.Username, replaces.ID) == k8s.ImpersonateTokenPrincipal(member.Username, tok.ID) {
		return nil, store.ErrConflict
	}
	if err = s.k8sMgr.EnsureTokenSpaceRBAC(r.Context(), cluster, space.Namespace, member.Username, tok.ID, perms); err != nil {
		s.cleanupGrantRBAC(r.Context(), tok)
		return nil, fmt.Errorf("could not configure namespace access")
	}
	if replaces != nil {
		err = s.store.ReplaceKubeconfigToken(r.Context(), replaces, tok)
	} else {
		err = s.store.CreateKubeconfigToken(r.Context(), tok)
	}
	if err != nil {
		s.cleanupGrantRBAC(r.Context(), tok)
		if err == store.ErrConflict {
			return nil, err
		}
		return nil, fmt.Errorf("could not persist grant")
	}
	cleanupPending := replaces != nil && !s.cleanupGrantRBAC(r.Context(), replaces)
	return map[string]any{
		"rbacCleanupPending": cleanupPending,
		"token":              tok,
		"rawToken":           rawToken,
		"kubeconfigYaml":     kubeconfigYAML,
		"skillMd":            skillZH,
		"skillMdEn":          skillEN,
		"aiAccessPackB64":    base64.StdEncoding.EncodeToString(zipBytes),
		"openApiUrl":         publicURL + "/openapi/v1",
		"mcpUrl":             publicURL + "/mcp",
		"aiKit":              teamKit.Summary(),
		"mcpTemplateJson":    openapi.RenderMCPTemplateJSON(publicURL, teamKit),
		"installScript":      openapi.RenderInstallScript(space.Name, space.Namespace, publicURL, teamKit),
	}, nil
}

// --- 6. CSV Batch Member Import & 1-Click Instant Offboarding ---

func (s *Server) handleImportMembersCSV(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin or team lead permission required")
		return
	}
	var req struct {
		CSVText       string `json:"csvText"`
		DefaultTeamID string `json:"defaultTeamId"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	if strings.TrimSpace(req.CSVText) == "" {
		writeErr(w, http.StatusBadRequest, "csvText is required")
		return
	}
	defTeamID := strings.TrimSpace(req.DefaultTeamID)
	if isTeamLead(me) {
		managed := me.ManagedTeamIDs()
		if len(managed) == 0 {
			writeErr(w, http.StatusForbidden, "team admin must manage at least one team")
			return
		}
		if defTeamID == "" {
			defTeamID = managed[0]
		} else if !me.IsLeadOf(defTeamID) {
			writeErr(w, http.StatusForbidden, "team lead can only import members into teams they manage")
			return
		}
	}
	if defTeamID == "" {
		defTeamID = "default"
	}
	teams, _ := s.store.ListTeams(r.Context())
	teamByName := map[string]string{}
	for _, t := range teams {
		teamByName[strings.ToLower(t.Name)] = t.ID
		teamByName[strings.ToLower(t.ID)] = t.ID
	}

	reader := csv.NewReader(strings.NewReader(req.CSVText))
	reader.FieldsPerRecord = -1
	rows, err := reader.ReadAll()
	if err != nil {
		writeErr(w, http.StatusBadRequest, fmt.Sprintf("parse csv failed: %v", err))
		return
	}

	created := 0
	skipped := 0
	var errs []string
	for i, row := range rows {
		if len(row) == 0 {
			continue
		}
		username := strings.ToLower(strings.TrimSpace(row[0]))
		if username == "" || strings.EqualFold(username, "username") || strings.HasPrefix(username, "#") {
			continue
		}
		display := username
		if len(row) > 1 && strings.TrimSpace(row[1]) != "" {
			display = strings.TrimSpace(row[1])
		}
		teamID := defTeamID
		if len(row) > 2 && strings.TrimSpace(row[2]) != "" && !isTeamLead(me) {
			if tid, ok := teamByName[strings.ToLower(strings.TrimSpace(row[2]))]; ok {
				teamID = tid
			}
		}
		role := "dev"
		if len(row) > 3 && strings.TrimSpace(row[3]) != "" {
			rVal := strings.ToLower(strings.TrimSpace(row[3]))
			if rVal == "dev" || rVal == "pm" || rVal == "qa" || (rVal == "lead" && isGlobalAdmin(me)) {
				role = rVal
			}
		}

		if _, err := s.store.GetMemberByUsername(r.Context(), username); err == nil {
			skipped++
			continue
		}
		m := &store.Member{
			ID:          uuid.NewString(),
			Username:    username,
			DisplayName: display,
			TeamID:      teamID,
			Role:        role,
			CanLogin:    false,
		}
		if err := s.store.CreateMember(r.Context(), m); err != nil {
			errs = append(errs, fmt.Sprintf("line %d (%s): %v", i+1, username, err))
			continue
		}
		created++
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"created": created,
		"skipped": skipped,
		"errors":  errs,
	})
}

func (s *Server) handleOffboardMember(w http.ResponseWriter, r *http.Request) {
	me := identityFromCtx(r.Context())
	if !isAdminOrOps(me) {
		writeErr(w, http.StatusForbidden, "admin or team lead permission required")
		return
	}
	id := chi.URLParam(r, "id")
	if id == me.UserID {
		writeErr(w, http.StatusBadRequest, "cannot offboard your own currently signed-in account")
		return
	}
	m, err := s.store.GetMemberByID(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "member not found")
		return
	}
	if isTeamLead(me) {
		if m.Role == "admin" || m.Role == "ops" {
			writeErr(w, http.StatusForbidden, "team lead can only offboard ordinary members in their own team")
			return
		}
		m.NormalizeMemberships()
		sharesManaged := false
		belongsToOther := false
		for _, tm := range m.Memberships {
			if me.IsLeadOf(tm.TeamID) {
				sharesManaged = true
			} else {
				belongsToOther = true
			}
		}
		if !sharesManaged {
			writeErr(w, http.StatusForbidden, "team lead can only offboard members in teams they manage")
			return
		}
		if belongsToOther {
			writeErr(w, http.StatusConflict, "this member also belongs to other teams; remove them from your team instead of disabling their global account")
			return
		}
	}

	m.Disabled = true
	m.CanLogin = false
	if err := s.store.UpdateMember(r.Context(), m); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	incomplete := s.store.DeleteSessionsByMemberID(r.Context(), m.ID) != nil
	revoked, cleanupPending := 0, 0
	grants, listErr := s.store.ListKubeconfigTokens(r.Context(), m.ID, "")
	if listErr != nil {
		incomplete = true
	}
	for _, tk := range grants {
		if !tk.Revoked {
			if err := s.store.RevokeKubeconfigToken(r.Context(), tk.ID); err != nil {
				incomplete = true
				continue
			}
			revoked++
		}
		if !s.cleanupGrantRBAC(r.Context(), tk) {
			cleanupPending++
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"memberId": m.ID, "username": m.Username, "disabled": true, "revokedTokens": revoked,
		"cleanupPending": incomplete || cleanupPending > 0, "rbacCleanupPending": cleanupPending,
	})
}

// --- 7. Enterprise SSO Config (Feishu / DingTalk / WeCom / OIDC) ---

func (s *Server) handleGetSSOConfig(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "global platform admin permission required")
		return
	}
	cfg, err := s.store.GetSSOConfig(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, cfg)
}

func (s *Server) handleSaveSSOConfig(w http.ResponseWriter, r *http.Request) {
	if !isGlobalAdmin(identityFromCtx(r.Context())) {
		writeErr(w, http.StatusForbidden, "global platform admin permission required")
		return
	}
	prev, _ := s.store.GetSSOConfig(r.Context())
	var req struct {
		Provider      string `json:"provider"`
		Enabled       bool   `json:"enabled"`
		IssuerURL     string `json:"issuerUrl"`
		ClientID      string `json:"clientId"`
		ClientSecret  string `json:"clientSecret"`
		ClearSecret   bool   `json:"clearSecret"`
		DefaultTeamID string `json:"defaultTeamId"`
		AutoCreate    bool   `json:"autoCreate"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	provider := strings.ToLower(strings.TrimSpace(req.Provider))
	if provider == "" {
		provider = "disabled"
	}
	if req.Enabled {
		if provider != "feishu" && provider != "oidc" {
			writeErr(w, http.StatusBadRequest, "only 'feishu' and 'oidc' SSO providers are supported")
			return
		}
		if strings.TrimSpace(req.ClientID) == "" {
			writeErr(w, http.StatusBadRequest, "SSO Client ID is required when enabled")
			return
		}
		if provider == "oidc" {
			u, err := url.Parse(strings.TrimSpace(req.IssuerURL))
			if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
				writeErr(w, http.StatusBadRequest, "a valid http(s) Issuer URL is required for generic OIDC")
				return
			}
		}
	}
	secret := strings.TrimSpace(req.ClientSecret)
	if req.ClearSecret || (prev != nil && prev.Provider != provider) {
		if secret == "" {
			secret = ""
		}
	} else if secret == "" && prev != nil {
		secret = prev.ClientSecret
	}
	cfg := &store.SSOConfig{
		Provider:      provider,
		Enabled:       req.Enabled,
		IssuerURL:     strings.TrimSpace(req.IssuerURL),
		ClientID:      strings.TrimSpace(req.ClientID),
		ClientSecret:  secret,
		HasSecret:     secret != "",
		DefaultTeamID: strings.TrimSpace(req.DefaultTeamID),
		AutoCreate:    req.AutoCreate,
	}
	if cfg.DefaultTeamID == "" {
		cfg.DefaultTeamID = "default"
	}
	if err := s.store.SaveSSOConfig(r.Context(), cfg); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, cfg)
}
