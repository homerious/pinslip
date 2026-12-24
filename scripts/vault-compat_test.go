package compatibility

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestVaultRoundTrip(t *testing.T) {
	dir := t.TempDir()
	vault := filepath.Join(dir, "vault")
	if err := os.Mkdir(vault, 0700); err != nil {
		t.Fatal(err)
	}
	// Compare the release commit and the working tree without changing Git state.
	root, err := filepath.Abs("..")
	if err != nil {
		t.Fatal(err)
	}
	run := func(cwd string, cmd string, args ...string) {
		c := exec.Command(cmd, args...)
		c.Dir = cwd
		if out, err := c.CombinedOutput(); err != nil {
			t.Fatalf("%s %s: %v", cmd, out, err)
		}
	}
	archive := filepath.Join(dir, "release.tar")
	run(root, "git", "archive", "--format=tar", "-o", archive, "65da8dd", "apps/service")
	run(dir, "tar", "-xf", archive)
	src := filepath.Join(dir, "check_test.go")
	if err = os.WriteFile(src, []byte(check), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ROUND_TRIP_DIR", vault)
	for i, base := range []string{dir, root, dir, root} {
		service := filepath.Join(base, "apps", "service")
		overlay := filepath.Join(dir, "overlay.json")
		data, _ := json.Marshal(map[string]any{"Replace": map[string]string{filepath.Join(service, "internal", "notes", "compat_check_test.go"): src}})
		if err = os.WriteFile(overlay, data, 0600); err != nil {
			t.Fatal(err)
		}
		t.Setenv("ROUND_TRIP_PHASE", string('A'+rune(i)))
		run(service, "go", "test", "-count=1", "-overlay", overlay, "./internal/notes", "-run", "^TestCompatCheck$")
		t.Log("phase", i+1, "passed")
	}
}

const check = `package notes

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"pinslip/service/internal/index"
	"pinslip/service/internal/storage"
	"strings"
	"testing"
)

func TestCompatCheck(t *testing.T) {
	root := os.Getenv("ROUND_TRIP_DIR")
	phase := os.Getenv("ROUND_TRIP_PHASE")
	if root == "" {
		t.Fatal("expected isolated vault")
	}
	p := func(name string) string { return filepath.Join(root, name) }
	for _, d := range []string{"notes", "inbox", "attachments", ".pinslip"} {
		if err := os.MkdirAll(p(d), 0700); err != nil {
			t.Fatal(err)
		}
	}
	db, err := index.Open(p(".pinslip/pinslip.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	s := NewService(storage.NewEngine(p("notes"), p("inbox"), p("attachments")), db)
	if err = s.Reindex(); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	NewHandler(s).Register(mux)
	call := func(method, path, body string) string {
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, httptest.NewRequest(method, "/api/"+path, strings.NewReader(body)))
		if w.Code != 200 {
			t.Fatal(phase, w.Code, path, w.Body.String())
		}
		return w.Body.String()
	}
	if phase == "A" {
		call("PUT", "settings", "{\"trashRetentionDays\":7}")
		call("PUT", "groups", "{\"groups\":[{\"id\":\"stack\",\"members\":[\"one\",\"two\"]}]}")
		call("PUT", "notes/one", "{\"content\":\"发票 ![x](../../attachments/img.png)\",\"folder\":\"子目录\",\"group\":\"stack\"}")
		call("PUT", "notes/two", "{\"content\":\"two\",\"group\":\"stack\"}")
		call("PUT", "notes/lost", "{\"content\":\"old\",\"inbox\":true}")
		if err = os.WriteFile(p("attachments/img.png"), []byte("fixture"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if phase == "B" {
		if !strings.Contains(call("GET", "notes/search?q=票", ""), "one") {
			t.Fatal("search")
		}
		call("PUT", "notes/one", "{\"content\":\"更新 ![x](../../attachments/img.png)\"}")
		var response map[string]string
		if err = json.Unmarshal([]byte(call("DELETE", "notes/lost", "")), &response); err != nil {
			t.Fatal(err)
		}
		data, _ := json.Marshal(response)
		if !strings.Contains(call("POST", "trash/restore", string(data)), "\"inbox\":true") {
			t.Fatal("restore")
		}
	}
	if phase == "D" {
		var list []map[string]string
		if err = json.Unmarshal([]byte(call("GET", "notes/one/history", "")), &list); err != nil || len(list) != 1 {
			t.Fatal(list, err)
		}
		path := "notes/one/history/" + list[0]["key"]
		if !strings.Contains(call("GET", path, ""), "发票") {
			t.Fatal("history unreadable")
		}
		call("POST", path+"/copy", "")
	}
	img, err := os.ReadFile(p("attachments/img.png"))
	if err != nil || string(img) != "fixture" || !strings.Contains(call("GET", "groups", ""), "stack") || !strings.Contains(call("GET", "settings", ""), "\"trashRetentionDays\":7") {
		t.Fatal(phase, "metadata")
	}
	n, err := s.Get("one")
	if err != nil || n.Group != "stack" || n.Folder != "子目录" || !strings.Contains(n.Content, "../../attachments/img.png") || (phase != "A" && !strings.Contains(n.Content, "更新")) {
		t.Fatal(n, err)
	}
}
`
