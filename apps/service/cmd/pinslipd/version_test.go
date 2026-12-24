package main

import "testing"

func TestProductVersion(t *testing.T) {
	for _, tc := range []struct{ desktop, build, want string }{
		{"1.3.0", "1.2.1", "1.3.0"}, {"", "1.2.1", "1.2.1"}, {"", "", "dev"},
	} {
		if got := productVersion(tc.desktop, tc.build); got != tc.want {
			t.Errorf("%+v: %s", tc, got)
		}
	}
}
