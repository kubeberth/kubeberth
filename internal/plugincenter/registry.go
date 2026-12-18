package plugincenter

import (
	"fmt"
	"strconv"
	"strings"

	"sigs.k8s.io/yaml"
)

// ConfigureRegistryPort changes only the client-facing port. The service's
// targetPort, Zot listener, and container readiness probe must stay in sync.
func ConfigureRegistryPort(manifest, requested string) (string, string, error) {
	port := strings.TrimSpace(requested)
	if port == "" {
		port = "5000"
	}
	n, err := strconv.ParseUint(port, 10, 16)
	if err != nil || n == 0 {
		return "", "", fmt.Errorf("registry service port must be between 1 and 65535")
	}
	docs := splitDocs(manifest)
	matched := false
	for i, doc := range docs {
		var obj map[string]any
		if err := yaml.Unmarshal([]byte(doc), &obj); err != nil {
			return "", "", fmt.Errorf("invalid registry manifest")
		}
		meta, _ := obj["metadata"].(map[string]any)
		if obj["kind"] != "Service" || meta["name"] != "kubeberth-registry" {
			continue
		}
		spec, _ := obj["spec"].(map[string]any)
		ports, _ := spec["ports"].([]any)
		for _, raw := range ports {
			item, _ := raw.(map[string]any)
			if item["name"] != "http" {
				continue
			}
			item["port"] = int(n)
			matched = true
		}
		data, err := yaml.Marshal(obj)
		if err != nil {
			return "", "", err
		}
		docs[i] = string(data)
	}
	if !matched {
		return "", "", fmt.Errorf("registry Service http port not found")
	}
	return strings.Join(docs, "\n---\n"), strconv.FormatUint(n, 10), nil
}
