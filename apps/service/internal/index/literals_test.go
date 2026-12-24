package index

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestLiteralSearch(t *testing.T) {
	db := newTestDB(t)
	records := []Record{{ID: "a", Content: "发票报销"}, {ID: "b", Content: "发票"}, {ID: "c", Content: "票"}, {ID: "d", Content: "日程", Tags: "发票"}}
	check := func(q string, n int) {
		t.Helper()
		hits, err := db.Search(q, 50)
		if err != nil || len(hits) != n {
			t.Errorf("%q: got %v %v, want %d", q, hits, err, n)
		}
	}
	for _, record := range records {
		if err := db.Upsert(record); err != nil {
			t.Fatal(err)
		}
	}
	check("票", 4)
	check("发票", 3)
	check("%", 0)
	check("_", 0)
	records = append(records, Record{ID: "e", Title: "车票 50%"}, Record{ID: "f", Content: "a_b"}, Record{ID: "g", Content: "C:\\local"})
	if err := db.Rebuild(records); err != nil {
		t.Fatal(err)
	}
	check("票", 5)
	check("发票", 3)
	check("%", 1)
	check("_", 1)
	check("\\", 1)
}
func TestSearchCorpus(t *testing.T) {
	if testing.Short() {
		t.Skip()
	}
	db := newTestDB(t)
	items := make([]Record, 2000)
	for i := range items {
		items[i] = Record{ID: fmt.Sprint(i), Title: fmt.Sprintf("第%d天", i), Content: strings.Repeat("发票报销和日程管理 Plan ", 10)}
	}
	start := time.Now()
	if err := db.Rebuild(items); err != nil {
		t.Fatal(err)
	}
	var size int
	if err := db.db.QueryRow("SELECT page_count*page_size FROM pragma_page_count,pragma_page_size").Scan(&size); err != nil {
		t.Fatal(err)
	}
	t.Log("rebuild", time.Since(start), "bytes", size)
	for _, q := range []string{"票", "发票"} {
		start = time.Now()
		for i := 0; i < 10; i++ {
			if _, err := db.Search(q, 50); err != nil {
				t.Fatal(err)
			}
		}
		t.Log(q, time.Since(start)/10)
	}
}
