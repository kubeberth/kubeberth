package events

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/kubeberth/kubeberth/internal/store"
)

const (
	EventRequestCreated      = "request.created"
	EventRequestAutoApproved = "request.auto_approved"
	EventRequestApproved     = "request.approved"
	EventRequestRejected     = "request.rejected"
	EventRequestExpired      = "request.expired"
	EventChartPublished      = "chart.published"
	EventReleaseDeployed     = "release.deployed"
	EventBuildStarted        = "build.started"
	EventTestPing            = "test.ping"
)

type Event struct {
	Type      string    `json:"type"`
	Timestamp time.Time `json:"timestamp"`
	Payload   any       `json:"payload"`
}

// Bus broadcasts platform lifecycle events asynchronously to enabled KBPlugin webhooks,
// including built-in rich payload formatters and HMAC-SHA256 signing for Feishu (飞书), DingTalk (钉钉), and WeCom (企业微信).
type Bus struct {
	repo      store.Repository
	client    *http.Client
	publicURL string
}

func NewBus(repo store.Repository, publicURL string) *Bus {
	return &Bus{
		repo:      repo,
		client:    &http.Client{Timeout: 6 * time.Second},
		publicURL: strings.TrimRight(publicURL, "/"),
	}
}

func (b *Bus) Publish(ctx context.Context, eventType string, payload any) {
	if b == nil || b.repo == nil {
		return
	}
	plugins, err := b.repo.ListPlugins(ctx, "")
	if err != nil || len(plugins) == 0 {
		return
	}
	ev := Event{Type: eventType, Timestamp: time.Now().UTC(), Payload: payload}
	for _, p := range plugins {
		if !p.Enabled || p.Endpoint == "" {
			continue
		}
		if !matchesPlugin(p, eventType) {
			continue
		}
		go func(pl *store.Plugin) {
			c, cancel := context.WithTimeout(context.Background(), 6*time.Second)
			defer cancel()
			if statusCode, respBody, err := b.deliver(c, pl, ev); err != nil || statusCode >= 400 {
				log.Printf("[events.Bus] webhook delivery failed plugin=%s event=%s status=%d err=%v body=%s",
					pl.Name, eventType, statusCode, err, truncate(respBody, 200))
			}
		}(p)
	}
}

// SendTest synchronously delivers a test ping to a webhook plugin and returns HTTP status + response snippet.
func (b *Bus) SendTest(ctx context.Context, p *store.Plugin) (int, string, error) {
	ev := Event{
		Type:      EventTestPing,
		Timestamp: time.Now().UTC(),
		Payload: map[string]any{
			"message":   "KubeBerth Webhook 连通性测试消息 · 连接正常！",
			"plugin":    p.DisplayName,
			"publicUrl": b.publicURL,
		},
	}
	return b.deliver(ctx, p, ev)
}

func (b *Bus) deliver(ctx context.Context, p *store.Plugin, ev Event) (int, string, error) {
	ch := detectChannel(p)
	endpoint := p.Endpoint
	raw := b.formatPayload(p, ch, ev)

	// DingTalk HMAC-SHA256 URL query signing when secret is configured
	if ch == "dingtalk" && p.SecretToken != "" {
		ts := time.Now().UnixMilli()
		stringToSign := fmt.Sprintf("%d\n%s", ts, p.SecretToken)
		mac := hmac.New(sha256.New, []byte(p.SecretToken))
		mac.Write([]byte(stringToSign))
		sign := url.QueryEscape(base64.StdEncoding.EncodeToString(mac.Sum(nil)))
		sep := "?"
		if strings.Contains(endpoint, "?") {
			sep = "&"
		}
		endpoint = fmt.Sprintf("%s%stimestamp=%d&sign=%s", endpoint, sep, ts, sign)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(raw))
	if err != nil {
		return 0, "", err
	}
	req.Header.Set("Content-Type", "application/json")
	if p.SecretToken != "" && ch != "dingtalk" && ch != "feishu" {
		req.Header.Set("Authorization", "Bearer "+p.SecretToken)
	}
	resp, err := b.client.Do(req)
	if err != nil {
		return 0, "", err
	}
	defer resp.Body.Close()
	bodyBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
	return resp.StatusCode, string(bodyBytes), nil
}

func detectChannel(p *store.Plugin) string {
	ch := strings.ToLower(strings.TrimSpace(p.Config["channel"]))
	if ch != "" {
		return ch
	}
	low := strings.ToLower(p.Endpoint)
	switch {
	case strings.Contains(low, "feishu") || strings.Contains(low, "larksuite"):
		return "feishu"
	case strings.Contains(low, "dingtalk"):
		return "dingtalk"
	case strings.Contains(low, "qyapi.weixin.qq.com"):
		return "wecom"
	default:
		return ""
	}
}

func (b *Bus) formatPayload(p *store.Plugin, ch string, ev Event) []byte {
	if ch == "" {
		raw, _ := json.Marshal(ev)
		return raw
	}

	var title, summary string
	if reqObj, ok := ev.Payload.(*store.ResourceRequest); ok {
		title, summary = formatRequestNotice(ev.Type, reqObj, b.publicURL)
	} else if buildObj, ok := ev.Payload.(*store.BuildRecord); ok {
		title = fmt.Sprintf("[KubeBerth 源码构建] %s · %s", buildObj.AppName, buildObj.Status)
		summary = fmt.Sprintf("- 命名空间: ns/%s\n- 目标镜像: %s\n- Git: %s (%s)", buildObj.Namespace, buildObj.TargetImage, buildObj.GitURL, buildObj.GitRef)
	} else {
		title = fmt.Sprintf("[KubeBerth 通知] %s", ev.Type)
		bRaw, _ := json.Marshal(ev.Payload)
		summary = fmt.Sprintf("- 时间: %s\n- 内容: %s", ev.Timestamp.Format(time.RFC3339), string(bRaw))
		if b.publicURL != "" {
			summary += "\n- 控制台: " + b.publicURL
		}
	}

	switch ch {
	case "feishu":
		body := map[string]any{
			"msg_type": "text",
			"content":  map[string]string{"text": title + "\n" + summary},
		}
		if p.SecretToken != "" {
			ts := time.Now().Unix()
			stringToSign := fmt.Sprintf("%d\n%s", ts, p.SecretToken)
			mac := hmac.New(sha256.New, []byte(stringToSign))
			body["timestamp"] = fmt.Sprintf("%d", ts)
			body["sign"] = base64.StdEncoding.EncodeToString(mac.Sum(nil))
		}
		raw, _ := json.Marshal(body)
		return raw
	case "dingtalk":
		raw, _ := json.Marshal(map[string]any{
			"msgtype": "markdown",
			"markdown": map[string]string{
				"title": title,
				"text":  "### " + title + "\n" + summary,
			},
		})
		return raw
	case "wecom":
		raw, _ := json.Marshal(map[string]any{
			"msgtype":  "markdown",
			"markdown": map[string]string{"content": "**" + title + "**\n" + summary},
		})
		return raw
	}
	raw, _ := json.Marshal(ev)
	return raw
}

func formatRequestNotice(eventType string, r *store.ResourceRequest, publicURL string) (string, string) {
	tierLabel := "🔴 人工审批"
	if r.RiskTier == "green" {
		tierLabel = "🟢 绿灯自动放行"
	} else if r.RiskTier == "yellow" {
		tierLabel = fmt.Sprintf("🟡 黄灯限时租约 (%dh)", r.LeaseHours)
	}
	title := fmt.Sprintf("[KubeBerth %s] %s · %s", tierLabel, eventType, r.SpaceName)
	lines := []string{
		fmt.Sprintf("- 申请单号: %s (%s)", r.ID, r.Type),
		fmt.Sprintf("- 集群 / 空间: %s / %s (ns/%s)", r.ClusterName, r.SpaceName, r.Namespace),
		fmt.Sprintf("- 申请人: @%s", r.Username),
		fmt.Sprintf("- 用途说明: %s", r.Reason),
	}
	if r.AccessURL != "" {
		lines = append(lines, "- 访问入口: "+r.AccessURL)
	}
	if r.ClaimName != "" {
		lines = append(lines, "- 存储卷 PVC: "+r.ClaimName)
	}
	if publicURL != "" {
		lines = append(lines, "- 控制台审批入口: "+publicURL)
	}
	return title, strings.Join(lines, "\n")
}

func matchesPlugin(p *store.Plugin, eventType string) bool {
	for _, capName := range p.Capabilities {
		if capName == eventType || capName == "*" {
			return true
		}
	}
	switch p.Type {
	case "approval-notifier":
		return eventType == EventRequestCreated ||
			eventType == EventRequestAutoApproved ||
			eventType == EventRequestApproved ||
			eventType == EventRequestRejected ||
			eventType == EventRequestExpired
	case "export-hook":
		return eventType == EventChartPublished
	case "pipeline-provider":
		return eventType == EventChartPublished || eventType == EventReleaseDeployed || eventType == EventBuildStarted
	}
	return false
}

func truncate(s string, max int) string {
	if len(s) <= max {
		return s
	}
	return s[:max] + "..."
}
