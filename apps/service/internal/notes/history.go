package notes

import (
	"net/http"
	"time"
)

func (s *Service) restoreCopy(id, key string) (*Note, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	it, err := s.store.Snapshot(id, key)
	if err != nil {
		return nil, err
	}
	now := time.Now().Format(time.RFC3339)
	it.FM.ID = NewID()
	it.FM.CreatedAt, it.FM.UpdatedAt = now, now
	if err = s.store.CreateRecovered(it); err != nil {
		return nil, err
	}
	if err = s.indexRecovered(it); err != nil {
		return nil, err
	}
	return toNote(it.FM, it.Body, it.Inbox, it.Folder), nil
}
func (h *Handler) versions(w http.ResponseWriter, r *http.Request) {
	list, err := h.svc.store.History(r.PathValue("id"))
	if err != nil {
		writeError(w, 500, err)
		return
	}
	writeJSON(w, 200, list)
}
func (h *Handler) previewVersion(w http.ResponseWriter, r *http.Request) {
	it, err := h.svc.store.Snapshot(r.PathValue("id"), r.PathValue("key"))
	if err != nil {
		writeError(w, 404, err)
		return
	}
	writeJSON(w, 200, map[string]string{"content": it.Body})
}
func (h *Handler) copyVersion(w http.ResponseWriter, r *http.Request) {
	n, err := h.svc.restoreCopy(r.PathValue("id"), r.PathValue("key"))
	if err != nil {
		writeError(w, 409, err)
		return
	}
	writeJSON(w, 200, n)
}
func (h *Handler) clearVersions(w http.ResponseWriter, r *http.Request) {
	h.svc.writeMu.Lock()
	defer h.svc.writeMu.Unlock()
	if err := h.svc.store.ClearHistory(r.PathValue("id")); err != nil {
		writeError(w, 500, err)
		return
	}
	writeJSON(w, 200, map[string]string{"status": "ok"})
}
