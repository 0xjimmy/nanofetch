package main

import (
	"fmt"
	"strings"
	"testing"
)

func TestVerifiedPublicInputs(t *testing.T) {
	values := make([]string, 14)
	var body strings.Builder
	body.WriteString("Public Inputs:\n==============\n  public_inputs ([Field; 14]):\n")
	for i := range values {
		values[i] = fmt.Sprint(i + 1000)
		fmt.Fprintf(&body, "    [%d]: %s\n", i, values[i])
	}
	if err := checkInputs([]byte(body.String()), values); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{
		strings.Replace(body.String(), "[11]: 1011", "[11]: 1012", 1),
		strings.Replace(body.String(), "[0]: 1000", "[1]: 1000", 1),
		body.String() + "    [14]: 0\n",
		strings.TrimSuffix(body.String(), "    [13]: 1013\n"),
	} {
		if err := checkInputs([]byte(bad), values); err == nil {
			t.Fatal("accepted a different proof statement")
		}
	}
}
