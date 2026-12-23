package api

import (
	"regexp"
	"sort"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"
)

var specOperationKeys = map[string]bool{
	"get": true, "put": true, "post": true, "delete": true,
	"options": true, "head": true, "patch": true, "trace": true,
}

// TestOpenAPIServedAndCoversRoutes checks the served schema against the registered
// HTTP routes.
func TestOpenAPIServedAndCoversRoutes(t *testing.T) {
	srv, _, _ := testServer(t)
	w := doReq(t, srv.Handler(), "GET", "/api/v1/openapi.yaml", "", nil)
	if w.Code != 200 || !strings.Contains(w.Header().Get("Content-Type"), "yaml") {
		t.Fatalf("%d %s", w.Code, w.Header().Get("Content-Type"))
	}
	var doc struct {
		OpenAPI string                    `yaml:"openapi"`
		Paths   map[string]map[string]any `yaml:"paths"`
	}
	if err := yaml.Unmarshal(w.Body.Bytes(), &doc); err != nil {
		t.Fatalf("invalid yaml: %v", err)
	}
	if !strings.HasPrefix(doc.OpenAPI, "3.") {
		t.Fatalf("openapi version: %q", doc.OpenAPI)
	}

	// specMethods maps each documented path to the set of HTTP methods it
	// declares an operation for.
	specMethods := map[string]map[string]bool{}
	for path, ops := range doc.Paths {
		methods := map[string]bool{}
		for key := range ops {
			if specOperationKeys[key] {
				methods[strings.ToUpper(key)] = true
			}
		}
		specMethods[path] = methods
	}

	routeMethods := map[string]map[string]bool{}
	for _, rt := range srv.routes {
		pattern := rt.pattern
		if pattern == "/api/" {
			continue
		}
		method, path, ok := strings.Cut(pattern, " ")
		if !ok {
			t.Fatalf("route pattern %q has no method prefix and is not the known /api/ catch-all", pattern)
		}
		if !strings.HasPrefix(path, "/api/v1/") {
			t.Fatalf("route pattern %q does not start with /api/v1/", pattern)
		}
		path = strings.TrimPrefix(path, "/api/v1")
		if routeMethods[path] == nil {
			routeMethods[path] = map[string]bool{}
		}
		routeMethods[path][method] = true
	}

	allPaths := map[string]bool{}
	for p := range specMethods {
		allPaths[p] = true
	}
	for p := range routeMethods {
		allPaths[p] = true
	}

	for _, path := range sortedKeys(allPaths) {
		spec, documented := specMethods[path]
		route, registered := routeMethods[path]
		switch {
		case registered && !documented:
			t.Errorf("route %s is registered (methods %v) but openapi.yaml has no such path", path, sortedKeys(route))
		case documented && !registered:
			t.Errorf("openapi.yaml documents path %s but no route registers it", path)
		default:
			for m := range route {
				if !spec[m] {
					t.Errorf("%s %s is registered but openapi.yaml does not document that method for %s (documented: %v)", m, path, path, sortedKeys(spec))
				}
			}
			for m := range spec {
				if !route[m] {
					t.Errorf("openapi.yaml documents %s %s but no route registers that method for %s (registered: %v)", m, path, path, sortedKeys(route))
				}
			}
		}
	}
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func TestOpenAPISettingsKeysMatchEditableSettings(t *testing.T) {
	srv, _, _ := testServer(t)
	w := doReq(t, srv.Handler(), "GET", "/api/v1/openapi.yaml", "", nil)
	if w.Code != 200 {
		t.Fatalf("GET openapi.yaml: %d", w.Code)
	}
	var doc struct {
		Paths map[string]map[string]any `yaml:"paths"`
	}
	if err := yaml.Unmarshal(w.Body.Bytes(), &doc); err != nil {
		t.Fatalf("invalid yaml: %v", err)
	}
	put, ok := doc.Paths["/settings"]["put"].(map[string]any)
	if !ok {
		t.Fatal("openapi.yaml has no PUT /settings operation")
	}
	description, _ := put["description"].(string)
	if description == "" {
		t.Fatal("PUT /settings has no description in openapi.yaml")
	}

	// The key list is the sentence between these two markers.
	const opening = "Editable keys:"
	const closing = "All other keys are rejected."
	_, rest, ok := strings.Cut(description, opening)
	if !ok {
		t.Fatalf("PUT /settings description no longer starts its key list with %q", opening)
	}
	list, ok := strings.CutSuffix(strings.TrimSpace(mustCutBefore(t, rest, closing)), ".")
	if !ok {
		list = strings.TrimSpace(mustCutBefore(t, rest, closing))
	}

	documented := map[string]bool{}
	for _, token := range settingsKeyToken.FindAllString(list, -1) {
		documented[token] = true
	}

	for key := range editableSettings {
		if strings.Contains(key, ".") {
			if !documented[key] {
				t.Errorf("editableSettings has %q but openapi.yaml's key list does not name it", key)
			}
			continue
		}
		if !strings.Contains(list, key) {
			t.Errorf("editableSettings has %q but openapi.yaml's key list does not name it", key)
		}
	}
	for key := range documented {
		if _, editable := editableSettings[key]; !editable {
			t.Errorf("openapi.yaml's key list names %q, which PUT /settings would reject as not editable", key)
		}
	}
}

var settingsKeyToken = regexp.MustCompile(`\b[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+\b`)

func mustCutBefore(t *testing.T, s, marker string) string {
	t.Helper()
	before, _, ok := strings.Cut(s, marker)
	if !ok {
		t.Fatalf("openapi.yaml's PUT /settings description no longer contains %q", marker)
	}
	return before
}
