package proxy

import (
	"net/http"
	"strings"
)

type ParsedK8sRequest struct {
	Verb        string
	APIGroup    string
	APIVersion  string
	Namespace   string
	Resource    string
	Name        string
	Subresource string
	IsDiscovery bool
	IsExec      bool
}

func ParseK8sRequest(method, rawPath, rawQuery string) ParsedK8sRequest {
	cleanPath := "/" + strings.TrimLeft(rawPath, "/")
	parts := splitNonEmpty(cleanPath)

	res := ParsedK8sRequest{}
	if len(parts) == 0 {
		res.IsDiscovery = true
		res.Verb = "get"
		return res
	}

	switch parts[0] {
	case "version", "healthz", "livez", "readyz", "openapi":
		res.IsDiscovery = true
		res.Verb = "get"
		return res
	}

	var rest []string
	if parts[0] == "api" {
		if len(parts) <= 2 {
			res.IsDiscovery = true
			res.Verb = "get"
			return res
		}
		res.APIGroup = ""
		res.APIVersion = parts[1]
		rest = parts[2:]
	} else if parts[0] == "apis" {
		if len(parts) <= 3 {
			res.IsDiscovery = true
			res.Verb = "get"
			return res
		}
		res.APIGroup = parts[1]
		res.APIVersion = parts[2]
		rest = parts[3:]
	} else {
		res.IsDiscovery = true
		res.Verb = strings.ToLower(method)
		return res
	}

	isWatchPath := false
	if len(rest) > 0 && rest[0] == "watch" {
		isWatchPath = true
		rest = rest[1:]
	}

	if len(rest) >= 2 && rest[0] == "namespaces" {
		res.Namespace = rest[1]
		rest = rest[2:]
	}

	if len(rest) >= 1 {
		res.Resource = rest[0]
	}
	if len(rest) >= 2 {
		res.Name = rest[1]
	}
	if len(rest) >= 3 {
		res.Subresource = strings.Join(rest[2:], "/")
	}

	res.IsExec = res.Resource == "pods" && (res.Subresource == "exec" || res.Subresource == "attach")
	res.Verb = resolveVerb(method, rawQuery, isWatchPath, res.Name != "", res.Subresource)
	return res
}

func resolveVerb(method, rawQuery string, isWatchPath, hasName bool, subresource string) string {
	if subresource == "exec" || subresource == "attach" {
		return "exec"
	}
	if subresource == "portforward" {
		return "portforward"
	}
	if subresource == "log" {
		return "logs"
	}
	switch strings.ToUpper(method) {
	case http.MethodGet, http.MethodHead:
		if isWatchPath || strings.Contains(rawQuery, "watch=true") || strings.Contains(rawQuery, "watch=1") {
			return "watch"
		}
		if hasName {
			return "get"
		}
		return "list"
	case http.MethodPost:
		return "create"
	case http.MethodPut:
		return "update"
	case http.MethodPatch:
		return "patch"
	case http.MethodDelete:
		return "delete"
	default:
		return strings.ToLower(method)
	}
}

func splitNonEmpty(p string) []string {
	raw := strings.Split(p, "/")
	out := make([]string, 0, len(raw))
	for _, s := range raw {
		if s != "" {
			out = append(out, s)
		}
	}
	return out
}
