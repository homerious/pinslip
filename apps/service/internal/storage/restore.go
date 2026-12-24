package storage

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

type Origin struct {
	Folder string `json:"folder"`
	Inbox  bool   `json:"inbox"`
}
type DeletedNote struct {
	Origin
	Key       string    `json:"key"`
	ID        string    `json:"id"`
	Title     string    `json:"title"`
	Legacy    bool      `json:"legacy"`
	DeletedAt time.Time `json:"deletedAt"`
}

func (e *Engine) localDir(name string) (string, error) {
	base := filepath.Join(filepath.Dir(e.notesDir), ".pinslip")
	dir := filepath.Join(base, name)
	for _, p := range []string{base, dir} {
		if err := checkDirectoryOrMissing(p); err != nil {
			return "", err
		}
	}
	return dir, nil
}
func originPath(dir, key string) string {
	return filepath.Join(dir, fmt.Sprintf("%x.json", sha256.Sum256([]byte(key))))
}

func writeExclusive(path string, data []byte) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		_ = os.Remove(path)
	}
	return err
}
func readRegular(path string) ([]byte, error) {
	st, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !st.Mode().IsRegular() {
		return nil, errors.New("expected regular file")
	}
	return os.ReadFile(path)
}

func (e *Engine) TrashWithKey(id string) (string, error) {
	p, inbox, err := e.Locate(id)
	if err != nil {
		return "", err
	}
	dir, err := e.localDir("trash-origins")
	if err != nil {
		return "", err
	}
	if err = checkDirectoryOrMissing(e.trashDir()); err != nil {
		return "", err
	}
	for _, d := range []string{dir, e.trashDir()} {
		if err = os.MkdirAll(d, 0700); err != nil {
			return "", err
		}
	}
	var nonce [8]byte
	if _, err = rand.Read(nonce[:]); err != nil {
		return "", err
	}
	key := time.Now().Format(trashNameLayout) + fmt.Sprintf("-%x-", nonce) + filepath.Base(p)
	origin := Origin{Inbox: inbox}
	if !inbox {
		origin.Folder = e.folderOf(p)
	}
	data, err := json.Marshal(origin)
	if err != nil {
		return "", err
	}
	sidecar := originPath(dir, key)
	if err = writeExclusive(sidecar, data); err != nil {
		return "", err
	}
	if err = os.Rename(p, filepath.Join(e.trashDir(), key)); err != nil {
		_ = os.Remove(sidecar)
		return "", err
	}
	return key, nil
}

var recoveryID = regexp.MustCompile("^[a-zA-Z0-9_-]{1,128}$")

func (e *Engine) deleted(key string) (DeletedNote, Item, error) {
	entry := DeletedNote{Key: key}
	var it Item
	if !filepath.IsLocal(key) || strings.ContainsAny(key, "/\\:") || !strings.HasSuffix(key, ".md") {
		return entry, it, ErrNotFound
	}
	if err := checkDirectoryOrMissing(e.trashDir()); err != nil {
		return entry, it, err
	}
	data, err := readRegular(filepath.Join(e.trashDir(), key))
	if err != nil {
		return entry, it, err
	}
	it.FM, it.Body, err = ParseNote(data)
	if err != nil || !recoveryID.MatchString(it.FM.ID) {
		return entry, it, ErrNotFound
	}
	entry.ID, entry.Title = it.FM.ID, it.FM.Title
	dir, err := e.localDir("trash-origins")
	if err != nil {
		return entry, it, err
	}
	meta, err := readRegular(originPath(dir, key))
	if errors.Is(err, os.ErrNotExist) {
		entry.Legacy = true
	} else if err != nil {
		return entry, it, err
	} else if err = json.Unmarshal(meta, &entry.Origin); err != nil {
		return entry, it, err
	}
	it.Inbox, it.Folder = entry.Inbox, entry.Folder
	return entry, it, nil
}
func (e *Engine) DeletedNotes() ([]DeletedNote, error) {
	result := []DeletedNote{}
	if err := checkDirectoryOrMissing(e.trashDir()); err != nil {
		return nil, err
	}
	files, err := os.ReadDir(e.trashDir())
	if errors.Is(err, os.ErrNotExist) {
		return result, nil
	}
	if err != nil {
		return nil, err
	}
	for i := len(files) - 1; i >= 0; i-- {
		f := files[i]
		if f.IsDir() {
			continue
		}
		entry, _, err := e.deleted(f.Name())
		if err != nil {
			continue
		}
		entry.DeletedAt, _ = trashEntryTime(f)
		result = append(result, entry)
	}
	return result, nil
}

// 只创建新文件。由调用方持有写锁，索引成功后才移除回收区原件。
func (e *Engine) CreateRecovered(it Item) error {
	if !recoveryID.MatchString(it.FM.ID) {
		return ErrNotFound
	}
	if _, _, err := e.Locate(it.FM.ID); !errors.Is(err, ErrNotFound) {
		return os.ErrExist
	}
	dir, err := e.folderMutationPath(it.Folder)
	if err != nil {
		return err
	}
	if it.Inbox {
		dir = e.inboxDir
		if err = checkDirectoryOrMissing(dir); err != nil {
			return err
		}
	}
	if err = os.MkdirAll(dir, 0755); err != nil {
		return err
	}
	it.FM.Group = ""
	data, err := MarshalNote(it.FM, it.Body)
	if err != nil {
		return err
	}
	return writeExclusive(filepath.Join(dir, FileNameFor(it.FM.ID, it.FM.Title, it.FM.CreatedAt)), data)
}

func (e *Engine) Restore(key string, folder *string, index func(Item) error) (Item, error) {
	entry, it, err := e.deleted(key)
	if err != nil {
		return it, err
	}
	if entry.Legacy {
		if folder == nil {
			return it, errors.New("destination required")
		}
		it.Folder = *folder
		it.Body = attachPrefixRe.ReplaceAllString(it.Body, strings.Repeat("../", folderDepth(*folder))+"attachments/")
	}
	if err = e.CreateRecovered(it); err != nil {
		return it, err
	}
	if err = index(it); err != nil {
		return it, err
	}
	if err = os.Remove(filepath.Join(e.trashDir(), key)); err != nil {
		return it, err
	}
	e.removeOrigin(key)
	return it, nil
}
func (e *Engine) removeOrigin(key string) {
	if dir, err := e.localDir("trash-origins"); err == nil {
		_ = os.Remove(originPath(dir, key))
	}
}
