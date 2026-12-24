package main

import (
	"errors"
	"reflect"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

func TestReadWindowPins(t *testing.T) {
	const pid = 1234
	owner := func(h windows.HWND, p *uint32) (uint32, error) {
		switch h {
		case 42:
			*p = pid
			return 1, nil
		case 99:
			*p = pid + 1
			return 2, nil
		default:
			return 0, errors.New("invalid HWND")
		}
	}
	for _, tc := range []struct {
		name  string
		pid   uint32
		input string
		want  []bool
	}{
		{"order", pid, "pin 42\nunpin 42\npin 42\n", []bool{true, false, true}},
		{"foreign and invalid", pid, "pin 99\nunpin 777\n", nil},
		{"invalid input", pid, "pin 0\nother 42\n42\npin -1\npin 4294967338\npin 42 99\n", nil},
		{"invalid pid", 0, "pin 42\n", nil},
		{"continue", pid, "bad\npin 99\nunpin 42\r\n", []bool{false}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var got []bool
			readWindowPins(strings.NewReader(tc.input), tc.pid, owner, func(hwnd windows.HWND, on bool) {
				if hwnd != 42 {
					t.Fatalf("unexpected HWND %d", hwnd)
				}
				got = append(got, on)
			})
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("got %v, want %v", got, tc.want)
			}
		})
	}
}
