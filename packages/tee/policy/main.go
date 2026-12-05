package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/0xjimmy/nanofetch/packages/tee/protocol"
)

func validate(raw []byte) (*protocol.FeedPolicy, [32]byte, error) {
	policy, hash, err := protocol.LoadAndHashPolicy(raw)
	if err != nil {
		return nil, hash, err
	}
	_, err = protocol.ResolveRequest(policy)
	return policy, hash, err
}

func generate(in io.Reader, out io.Writer) error {
	raw, err := protocol.ReadBounded(in, protocol.MaxPolicyBytes)
	if err != nil {
		return err
	}
	limits := protocol.DefaultJSONLimits
	limits.MaxStringBytes = len(raw)
	value, err := protocol.ParseStrictJSON(raw, limits)
	if err != nil {
		return err
	}
	draft, ok := value.(map[string]any)
	if !ok {
		return fmt.Errorf("expected a policy object")
	}
	name, ok := draft["name"].(string)
	if !ok {
		return fmt.Errorf("policy needs a name")
	}
	draft["feedId"] = fmt.Sprintf("%x", protocol.ComputeFeedID(name))
	raw, err = json.MarshalIndent(draft, "", "  ")
	if err != nil {
		return err
	}
	if _, _, err := validate(raw); err != nil {
		return err
	}
	_, err = fmt.Fprintln(out, string(raw))
	return err
}

func verify(in io.Reader, out io.Writer) error {
	raw, err := protocol.ReadBounded(in, protocol.MaxPolicyBytes)
	if err != nil {
		return err
	}
	policy, hash, err := validate(raw)
	if err != nil {
		return err
	}
	_, err = fmt.Fprintf(out, "%s %x\n", policy.Name, hash)
	return err
}

func run(args []string, in io.Reader, out io.Writer) error {
	if len(args) == 1 && args[0] == "generate" {
		return generate(in, out)
	}
	if len(args) == 2 && args[0] == "verify" && args[1] == "-" {
		return verify(in, out)
	}
	if len(args) != 1 || args[0] != "verify" {
		return fmt.Errorf("use generate < draft.json, verify - < policy.json, or verify for all shipped policies")
	}
	paths, err := filepath.Glob("../policies/feeds/*.json")
	if err != nil {
		return err
	}
	if len(paths) == 0 {
		return fmt.Errorf("no shipped policies found")
	}
	for _, path := range paths {
		file, err := os.Open(path)
		if err != nil {
			return err
		}
		err = verify(file, out)
		file.Close()
		if err != nil {
			return fmt.Errorf("%s: %w", path, err)
		}
	}
	return nil
}

func main() {
	if err := run(os.Args[1:], os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
