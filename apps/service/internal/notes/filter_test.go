package notes

import (
	"fmt"
	"net/url"
	"testing"
)

func TestScopedTasks(t *testing.T) {
	s, _ := newTestService(t)
	for i := 0; i < 55; i++ {
		if _, err := s.Save(fmt.Sprintf("scope%03d", i), SaveInput{Content: strPtr("项目")}); err != nil {
			t.Fatal(err)
		}
	}
	for i, body := range []string{"项目\n- [ ] 待办", "项目\n~~~md\n- [ ] 示例\n~~~", "普通 - [ ] 文字", "- [x] 完成", "    - [ ] 缩进代码", "- 父\n  - [ ] 子项"} {
		if _, err := s.Save(fmt.Sprintf("task%03d", i), SaveInput{Content: &body, Tags: []string{"标签"}, Folder: strPtr("子目录")}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := s.Save("inbox123", SaveInput{Content: strPtr("- [ ] 收件"), Inbox: boolPtr(true)}); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		q, params string
		n         int
	}{{"项目", "folder=子目录&todo=true&tag=标签", 1}, {"", "todo=true", 3}, {"", "todo=true&inbox=true", 1}, {"", "folder=&todo=true", 0}, {"", "tag=其他", 0}} {
		v, _ := url.ParseQuery(tc.params)
		hits, err := s.filteredSearch(tc.q, 50, v)
		if err != nil || len(hits) != tc.n {
			t.Fatalf("%s: %v %v", tc.params, hits, err)
		}
	}
}
