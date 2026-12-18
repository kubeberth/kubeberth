package k8s

import (
	"encoding/pem"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
)

func TestAccessPackTLS(t *testing.T) {
	endpoint := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	endpoint.Config.ErrorLog = log.New(io.Discard, "", 0)
	endpoint.StartTLS()
	defer endpoint.Close()
	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: endpoint.Certificate().Raw})
	for _, tc := range []struct {
		name, url string
		ca        []byte
		wantOK    bool
	}{
		{"system rejects untrusted certificate", endpoint.URL, nil, false},
		{"embedded public certificate", endpoint.URL, ca, true},
		{"hostname mismatch", strings.Replace(endpoint.URL, "127.0.0.1", "localhost", 1), ca, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			config, err := RenderUserKubeconfig(tc.url, "c1", "dev", "app", "member", "", tc.ca)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(config, "insecure-skip-tls-verify") {
				t.Fatal("verification disabled")
			}
			cfg, err := clientcmd.RESTConfigFromKubeConfig([]byte(config))
			if err != nil {
				t.Fatal(err)
			}
			client, err := rest.HTTPClientFor(cfg)
			if err != nil {
				t.Fatal(err)
			}
			resp, err := client.Get(cfg.Host)
			if resp != nil {
				resp.Body.Close()
			}
			if (err == nil) != tc.wantOK {
				t.Fatalf("connection success = %v, want %v", err == nil, tc.wantOK)
			}
		})
	}
}

func TestAccessPackHTTPCompatibility(t *testing.T) {
	config, err := RenderUserKubeconfig("http://localhost:8080", "c1", "dev", "app", "member", "")
	if err != nil {
		t.Fatal(err)
	}
	cfg, err := clientcmd.RESTConfigFromKubeConfig([]byte(config))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Host != "http://localhost:8080/k8s-proxy/c1/t/" {
		t.Fatal("HTTP compatibility route changed")
	}
}
