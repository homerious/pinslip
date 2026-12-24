package notes

import (
	"os"
	"path/filepath"
	"pinslip/service/internal/storage"
	"strings"
	"testing"
)

func TestRestore(t *testing.T) {
	s, e := newTestService(t)
	for _, inbox := range []bool{false, true} {
		folder := "a/b"
		if inbox {
			folder = ""
		}
		body := "票 ![img](" + strings.Repeat("../", 1+2*btoi(!inbox)) + "attachments/a.png)"
		_, err := s.Save("lost123", SaveInput{Folder: &folder, Inbox: &inbox, Group: strPtr("gone"), Content: &body})
		if err != nil {
			t.Fatal(err)
		}
		src, _, _ := e.Locate("lost123")
		key, err := s.deleteWithKey("lost123", "")
		if err != nil {
			t.Fatal(err)
		}
		if !inbox {
			if err = os.Remove(filepath.Dir(src)); err != nil {
				t.Fatal(err)
			}
		}
		entries, err := e.DeletedNotes()
		if err != nil || len(entries) != 1 || entries[0].Key != key || entries[0].Legacy {
			t.Fatal(entries, err)
		}
		if _, err = s.restore(key, nil); err != nil {
			t.Fatal(err)
		}
		n, err := s.Get("lost123")
		if err != nil || n.Inbox != inbox || n.Folder != folder || n.Group != "" || strings.TrimSpace(n.Content) != body {
			t.Fatal(n, err)
		}
		h, err := s.Search("票", 1)
		if err != nil || len(h) != 1 {
			t.Fatal(h, err)
		}
		if err = e.Delete("lost123"); err != nil {
			t.Fatal(err)
		}
	}
}
func btoi(b bool) int {
	if b {
		return 1
	}
	return 0
}
func TestLegacyAndConflict(t *testing.T) {
	s, e := newTestService(t)
	_, err := s.Save("legacy123", SaveInput{Content: strPtr("![x](../attachments/a.png)")})
	if err != nil {
		t.Fatal(err)
	}
	p, _, _ := e.Locate("legacy123")
	dir := filepath.Join(filepath.Dir(filepath.Dir(p)), ".trash")
	if err = os.MkdirAll(dir, 0755); err != nil {
		t.Fatal(err)
	}
	key := "20260101-000000-" + filepath.Base(p)
	if err = os.Rename(p, filepath.Join(dir, key)); err != nil {
		t.Fatal(err)
	}
	if _, err = s.restore(key, nil); err == nil {
		t.Fatal("missing destination")
	}
	for _, bad := range []string{"../outside", "a/b", "C:bad"} {
		if _, err = s.restore(bad, strPtr("")); err == nil {
			t.Fatal(bad)
		}
	}
	if _, err = s.restore(key, strPtr("../bad")); err == nil {
		t.Fatal("traversal")
	}
	if err = e.Save(&storage.Frontmatter{ID: "legacy123"}, "occupied", true); err != nil {
		t.Fatal(err)
	}
	if _, err = s.restore(key, strPtr("a")); err == nil {
		t.Fatal("duplicate")
	}
	if err = e.Delete("legacy123"); err != nil {
		t.Fatal(err)
	}
	n, err := s.restore(key, strPtr("a"))
	if err != nil || !strings.Contains(n.Content, "../../attachments/") {
		t.Fatal(n, err)
	}
}
