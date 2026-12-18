package main

import (
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"
)

func onboardingHTTPClient(caFile string) (*http.Client, error) {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	if caFile != "" {
		data, err := loadAccessPackCA(caFile)
		if err != nil {
			return nil, err
		}
		roots, err := x509.SystemCertPool()
		if err != nil {
			roots = x509.NewCertPool()
		}
		if len(data) > 0 && !roots.AppendCertsFromPEM(data) {
			return nil, fmt.Errorf("invalid public CA")
		}
		transport.TLSClientConfig = &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}
	}
	return &http.Client{Timeout: 30 * time.Second, Transport: transport}, nil
}

func bootstrapPublicURL(publicHost, addr string) (string, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return "", fmt.Errorf("--addr must be host:port or :port")
	}
	n, err := strconv.Atoi(port)
	if err != nil || n < 1 || n > 65535 {
		return "", fmt.Errorf("--addr requires a port between 1 and 65535")
	}
	validHost := func(value string) bool {
		return strings.IndexFunc(value, func(c rune) bool {
			return !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.ContainsRune(".:-", c))
		}) < 0
	}
	publicHost = strings.Trim(publicHost, "[]")
	if !validHost(host) || !validHost(publicHost) {
		return "", fmt.Errorf("invalid listen or public hostname; provide a hostname or IP without a scheme or port")
	}
	if publicHost != "" {
		host = publicHost
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	if strings.Contains(host, ":") && net.ParseIP(host) == nil {
		return "", fmt.Errorf("invalid public IP address")
	}
	return "http://" + net.JoinHostPort(host, port), nil
}
