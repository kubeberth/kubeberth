package openapi

import (
	"archive/zip"
	"bytes"
	"io"
	"strings"
	"testing"

	"github.com/kubeberth/kubeberth/internal/ext"
	"github.com/kubeberth/kubeberth/internal/k8s"
	"github.com/kubeberth/kubeberth/internal/store"
	"k8s.io/client-go/tools/clientcmd"
)

func TestSkillAndPackDocumentationExcludeClientCredentials(t *testing.T) {
	credential := ext.RandomHex(24)
	registryURL := "https://operator:" + credential + "@registry.example.org/team?auth=" + credential
	pluginURL := "http://localhost:8080/private/" + credential + "?authorization=" + credential
	sc := SkillContext{
		Cluster: &store.Cluster{Name: "dev", Env: "dev", Arch: "amd64", PoolConfig: store.DefaultClusterPoolConfig()},
		Space:   &store.Space{Name: "orders", Namespace: "orders-dev", RegistryURL: registryURL},
		Member:  &store.Member{Username: "developer"},
		PluginTools: []store.PluginAITool{
			{Name: "safe_tool", Method: "POST", Path: "/plugins/tool", Description: "Safe relative path"},
			{Name: "configured_endpoint", Method: "POST", Path: pluginURL, Description: "Configured privately"},
		},
	}
	zh := RenderSkillMarkdown(sc, "zh")
	en := RenderSkillMarkdown(sc, "en")
	for _, doc := range []string{zh, en} {
		for _, unsafe := range []string{credential, registryURL, pluginURL, "export KB_TOKEN=", "export KB_API="} {
			if strings.Contains(doc, unsafe) {
				t.Fatal("AI documentation contains a private value or concrete credential assignment")
			}
		}
		for _, placeholder := range []string{"${KUBECONFIG:", "${KB_API:", "${KB_TOKEN:", "$KB_TOKEN", "$KB_REGISTRY", "$KB_PLUGIN_PATH", "/plugins/tool"} {
			if !strings.Contains(doc, placeholder) {
				t.Fatal("AI documentation lost required placeholders or safe plugin path")
			}
		}
	}
	if !strings.Contains(zh, "禁止打开、读取、打印") || !strings.Contains(en, "Never open, read, print") {
		t.Fatal("missing client credential handling guidance")
	}
	config, err := k8s.RenderUserKubeconfig("http://127.0.0.1:8080", "cluster", "dev", "orders-dev", "developer", credential)
	if err != nil {
		t.Fatal("could not generate client configuration")
	}
	parsed, err := clientcmd.RESTConfigFromKubeConfig([]byte(config))
	if err != nil || !strings.HasSuffix(parsed.Host, "/t/"+credential) {
		t.Fatal("HTTP client compatibility was changed")
	}
	rawConfig, err := clientcmd.Load([]byte(config))
	if err != nil {
		t.Fatal("client configuration could not be loaded")
	}
	foundCredential := false
	for _, auth := range rawConfig.AuthInfos {
		foundCredential = foundCredential || auth.Token == credential
	}
	if !foundCredential {
		t.Fatal("client credential was removed from its private configuration")
	}
	packed, err := BuildAccessPackZip("orders", "orders-dev", config, zh, en)
	if err != nil {
		t.Fatal("could not generate access pack")
	}
	zr, err := zip.NewReader(bytes.NewReader(packed), int64(len(packed)))
	if err != nil {
		t.Fatal("could not read access pack")
	}
	count := 0
	for _, file := range zr.File {
		reader, err := file.Open()
		if err != nil {
			t.Fatal("could not open pack entry")
		}
		contents, err := io.ReadAll(reader)
		reader.Close()
		if err != nil {
			t.Fatal("could not read pack entry")
		}
		if file.Name == "kubeconfig.yaml" {
			if string(contents) != config {
				t.Fatal("client configuration changed during packaging")
			}
			continue
		}
		count++
		if strings.Contains(string(contents), credential) || strings.Contains(string(contents), parsed.Host) {
			t.Fatal("AI-facing pack documentation contains client credentials")
		}
	}
	if count != 3 {
		t.Fatal("missing bilingual skill or README")
	}
}
