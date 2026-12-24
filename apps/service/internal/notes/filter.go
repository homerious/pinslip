package notes

import (
	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	ext "github.com/yuin/goldmark/extension/ast"
	"github.com/yuin/goldmark/text"
	"net/url"
	"pinslip/service/internal/index"
	"slices"
	"strings"
)

var taskMarkdown = goldmark.New(goldmark.WithExtensions(extension.TaskList))

func hasOpenTask(body string) bool {
	if !strings.Contains(body, "[ ]") {
		return false
	}
	tree := taskMarkdown.Parser().Parse(text.NewReader([]byte(body)))
	found := false
	_ = ast.Walk(tree, func(n ast.Node, entering bool) (ast.WalkStatus, error) {
		if box, ok := n.(*ext.TaskCheckBox); ok && entering && !box.IsChecked {
			found = true
			return ast.WalkStop, nil
		}
		return ast.WalkContinue, nil
	})
	return found
}

// 先按磁盘内容确定候选集，再由 FTS 按相关性取前 limit 条。
func (s *Service) filteredSearch(q string, limit int, v url.Values) ([]index.Hit, error) {
	inbox, todo, tag := v.Get("inbox") == "true", v.Get("todo") == "true", v.Get("tag")
	if !inbox && !v.Has("folder") && !todo && tag == "" {
		return s.Search(q, limit)
	}
	items, err := s.store.List()
	if err != nil {
		return nil, err
	}
	if limit <= 0 {
		limit = 50
	}
	matches := map[string]Meta{}
	hits := []index.Hit{}
	q = strings.TrimSpace(q)
	for _, it := range items {
		if inbox && !it.Inbox || v.Has("folder") && (it.Inbox || it.Folder != v.Get("folder")) {
			continue
		}
		if tag != "" && !slices.Contains(it.FM.Tags, tag) || todo && !hasOpenTask(it.Body) {
			continue
		}
		m := toMeta(it.FM, it.Body, it.Inbox, it.Folder)
		if q != "" {
			matches[m.ID] = m
			continue
		}
		hits = append(hits, index.Hit{ID: m.ID, Title: m.Title, Snippet: m.Excerpt, Conflicted: m.Conflicted})
		if len(hits) == limit {
			break
		}
	}
	if q == "" {
		return hits, nil
	}
	return s.SearchMatching(q, limit, matches)
}
