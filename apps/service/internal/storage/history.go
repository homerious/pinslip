package storage

import (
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

const (
	sampleInterval = 5 * time.Minute
	historyAge     = 30 * 24 * time.Hour
	historyCount   = 20
	historyBytes   = 32 << 20
	historyStamp   = "20060102T150405.000000000Z"
)

var snapshotName = regexp.MustCompile("^[0-9]{8}T[0-9]{6}[.][0-9]{9}Z-[a-f0-9]{64}[.]json$")
var historyBucket = regexp.MustCompile("^[a-f0-9]{64}$")

type Version struct {
	Key  string    `json:"key"`
	At   time.Time `json:"at"`
	Size int64     `json:"-"`
}
type snapshotData struct {
	Origin
	Markdown string
}

func (e *Engine) historyPath(id string) (string, error) {
	dir, err := e.localDir("history")
	if err != nil {
		return "", err
	}
	p := filepath.Join(dir, fmt.Sprintf("%x", sha256.Sum256([]byte(id))))
	return p, checkDirectoryOrMissing(p)
}
func listVersions(dir string) ([]Version, error) {
	list := []Version{}
	files, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return list, nil
	}
	if err != nil {
		return nil, err
	}
	for i := len(files) - 1; i >= 0; i-- {
		f := files[i]
		key := f.Name()
		if !snapshotName.MatchString(key) || !f.Type().IsRegular() {
			continue
		}
		info, err := f.Info()
		if err != nil {
			return nil, err
		}
		at, err := time.Parse(historyStamp, key[:len(historyStamp)])
		if err != nil {
			continue
		}
		list = append(list, Version{key, at, info.Size()})
	}
	return list, nil
}
func (e *Engine) History(id string) ([]Version, error) {
	dir, err := e.historyPath(id)
	if err != nil {
		return nil, err
	}
	return listVersions(dir)
}
func trimVersions(dir string, now time.Time) error {
	list, err := listVersions(dir)
	if err != nil {
		return err
	}
	var size int64
	for i, v := range list {
		size += v.Size
		if i >= historyCount || size > historyBytes || now.Sub(v.At) > historyAge {
			if err = os.Remove(filepath.Join(dir, v.Key)); err != nil {
				return err
			}
		}
	}
	return nil
}
func (e *Engine) Capture(it Item, now time.Time) error {
	dir, err := e.historyPath(it.FM.ID)
	if err != nil {
		return err
	}
	list, err := listVersions(dir)
	if err != nil {
		return err
	}
	if len(list) > 0 && now.Sub(list[0].At) >= 0 && now.Sub(list[0].At) < sampleInterval {
		return nil
	}
	md, err := MarshalNote(it.FM, it.Body)
	if err != nil {
		return err
	}
	data, err := json.Marshal(snapshotData{Origin: Origin{Folder: it.Folder, Inbox: it.Inbox}, Markdown: string(md)})
	if err != nil {
		return err
	}
	if len(data) > historyBytes {
		return errors.New("snapshot exceeds 32 MiB")
	}
	key := fmt.Sprintf("%s-%x.json", now.UTC().Format(historyStamp), sha256.Sum256(data))
	if err = os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	if err = writeExclusive(filepath.Join(dir, key), data); err != nil {
		return err
	}
	return trimVersions(dir, now)
}
func (e *Engine) Snapshot(id, key string) (Item, error) {
	var it Item
	if !snapshotName.MatchString(key) {
		return it, ErrNotFound
	}
	dir, err := e.historyPath(id)
	if err != nil {
		return it, err
	}
	data, err := readRegular(filepath.Join(dir, key))
	if err != nil {
		return it, err
	}
	if !strings.HasSuffix(key, fmt.Sprintf("-%x.json", sha256.Sum256(data))) {
		return it, errors.New("snapshot checksum mismatch")
	}
	var record snapshotData
	if err = json.Unmarshal(data, &record); err != nil {
		return it, err
	}
	it.FM, it.Body, err = ParseNote([]byte(record.Markdown))
	if err != nil || it.FM.ID != id {
		return Item{}, ErrNotFound
	}
	it.Folder, it.Inbox = record.Folder, record.Inbox
	return it, nil
}
func (e *Engine) CleanHistory(now time.Time) error {
	dir, err := e.localDir("history")
	if err != nil {
		return err
	}
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	for _, f := range entries {
		if !historyBucket.MatchString(f.Name()) || !f.IsDir() {
			continue
		}
		p := filepath.Join(dir, f.Name())
		if err = checkDirectoryOrMissing(p); err != nil {
			return err
		}
		if err = trimVersions(p, now); err != nil {
			return err
		}
	}
	return nil
}
func (e *Engine) ClearHistory(id string) error {
	dir, err := e.historyPath(id)
	if err != nil {
		return err
	}
	list, err := listVersions(dir)
	if err != nil {
		return err
	}
	for _, v := range list {
		if err = os.Remove(filepath.Join(dir, v.Key)); err != nil {
			return err
		}
	}
	return nil
}
