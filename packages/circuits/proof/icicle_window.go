package proof

import (
	"errors"
	"os"
	"strconv"
)

func configureICICLEWindow() error {
	// ICICLE v3.2.2 defaults to window 16, which hits an illegal memory access on
	// Ada Lovelace (sm_89 / L4). Window 13 is optimal on both sm_75 and sm_89.
	if raw := os.Getenv("ICICLE_MSM_MAX_WINDOW"); raw == "" {
		return os.Setenv("ICICLE_MSM_MAX_WINDOW", "13")
	} else if n, err := strconv.Atoi(raw); err != nil || n < 1 || n > 15 {
		return errors.New("ICICLE_MSM_MAX_WINDOW must be between 1 and 15")
	}
	return nil
}
