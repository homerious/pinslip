package notes

import (
	"os"
	"path/filepath"
	"pinslip/service/internal/storage"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestLocalHistory(t *testing.T) {
	s, e := newTestService(t)
	id := "history1"
	save := func(patch SaveInput) {
		if _, err := s.Save(id, patch); err != nil {
			t.Fatal(err)
		}
	}
	save(SaveInput{Content: strPtr("before"), Folder: strPtr("test")})
	save(SaveInput{Pin: boolPtr(true)})
	list, err := e.History(id)
	if err != nil || len(list) != 0 {
		t.Fatal(list, err)
	}
	save(SaveInput{Content: strPtr("second")})
	save(SaveInput{Content: strPtr("current")})
	list, err = e.History(id)
	if err != nil || len(list) != 1 {
		t.Fatal(list, err)
	}
	key := list[0].Key
	if _, err = e.Snapshot("other", key); err == nil {
		t.Fatal("cross-note read")
	}
	if _, err = e.Snapshot(id, "../"); err == nil {
		t.Fatal("traversal")
	}
	n, err := s.restoreCopy(id, key)
	if err != nil || n.ID == id || n.Folder != "test" || strings.TrimSpace(n.Content) != "before" {
		t.Fatal(n, err)
	}
	live, _ := s.Get(id)
	if strings.TrimSpace(live.Content) != "current" {
		t.Fatal(live)
	}
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Go(func() {
			if _, err := s.Save(id, SaveInput{Content: strPtr("new")}); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	if err = s.Delete(id); err != nil {
		t.Fatal(err)
	}
	if _, err = e.Snapshot(id, key); err != nil {
		t.Fatal(err)
	}
	if err = e.CleanHistory(time.Now().Add(31 * 24 * time.Hour)); err != nil {
		t.Fatal(err)
	}
	if _, err = e.Snapshot(id, key); err == nil {
		t.Fatal("expired")
	}
}
func TestHistoryLimitsAndDamage(t *testing.T) {
	s, e := newTestService(t)
	if _, err := s.Save("abc", SaveInput{Content: strPtr("safe")}); err != nil {
		t.Fatal(err)
	}
	src, _, _ := e.Locate("abc")
	dir := filepath.Join(filepath.Dir(filepath.Dir(src)), ".pinslip", "history")
	if err := os.MkdirAll(filepath.Dir(dir), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dir, []byte("blocked"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Save("abc", SaveInput{Content: strPtr("after")}); err == nil {
		t.Fatal("expected failure")
	}
	live, _ := s.Get("abc")
	if strings.TrimSpace(live.Content) != "safe" {
		t.Fatal(live)
	}
	if err := os.Remove(dir); err != nil {
		t.Fatal(err)
	}
	for i := 25; i > 0; i-- {
		it := storage.Item{FM: &storage.Frontmatter{ID: "abc"}, Body: "original"}
		if err := e.Capture(it, time.Now().Add(-time.Duration(i)*time.Hour)); err != nil {
			t.Fatal(err)
		}
	}
	list, err := e.History("abc")
	if err != nil || len(list) != 20 {
		t.Fatal(len(list), err)
	}
	files, _ := filepath.Glob(filepath.Join(dir, "*", list[0].Key))
	if len(files) != 1 {
		t.Fatal(files)
	}
	if err = os.WriteFile(files[0], []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = s.restoreCopy("abc", list[0].Key); err == nil {
		t.Fatal("corrupted")
	}
	if err = e.ClearHistory("abc"); err != nil {
		t.Fatal(err)
	}
}
