package proof

import (
	"os"
	"testing"
)

func TestConfigureICICLEWindow(t *testing.T) {
	const key = "ICICLE_MSM_MAX_WINDOW"
	for _, tc := range []struct {
		name, input, want string
	}{
		{"unset", "", "13"},
		{"empty", "", "13"},
		{"minimum", "1", "1"},
		{"recommended", "13", "13"},
		{"maximum", "15", "15"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv(key, tc.input)
			if tc.name == "unset" {
				if err := os.Unsetenv(key); err != nil {
					t.Fatal(err)
				}
			}
			if err := configureICICLEWindow(); err != nil {
				t.Fatal(err)
			}
			if got := os.Getenv(key); got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}
	for _, input := range []string{"0", "-1", "16", "100", "abc", " 13", "13 ", "\t13\n", " "} {
		t.Run("reject_"+input, func(t *testing.T) {
			t.Setenv(key, input)
			if err := configureICICLEWindow(); err == nil {
				t.Fatalf("accepted %q", input)
			}
			if os.Getenv(key) != input {
				t.Fatal("changed invalid window")
			}
		})
	}
}
