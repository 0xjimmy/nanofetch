//go:build icicle

package proof

import (
	"errors"
	"fmt"
	"os"
	"sync"

	"github.com/consensys/gnark/backend/accelerated/icicle"
	icicleG16 "github.com/consensys/gnark/backend/accelerated/icicle/groth16/bls12-381"
	g16 "github.com/consensys/gnark/backend/groth16/bls12-381"
	"github.com/consensys/gnark/backend/witness"
	icicleRuntime "github.com/ingonyama-zk/icicle-gnark/v3/wrappers/golang/runtime"
)

type backendState struct {
	iciclePK icicleG16.ProvingKey
	pinKeys  bool
}

// The curve-specific Prove entry point skips gnark's backend loader.
var loadCUDA = sync.OnceValue(func() error {
	if err := icicleRuntime.LoadBackendFromEnvOrDefault(); err != icicleRuntime.Success {
		return fmt.Errorf("load ICICLE backend: %s", err.AsString())
	}
	device := icicleRuntime.CreateDevice(icicle.CUDA.String(), 0)
	if !icicleRuntime.IsDeviceAvailable(&device) || icicleRuntime.SetDevice(&device) != icicleRuntime.Success {
		return errors.New("ICICLE CUDA device 0 unavailable")
	}
	return nil
})

func (p *Prover) initBackend() error {
	if err := configureICICLEWindow(); err != nil {
		return err
	}
	p.iciclePK = icicleG16.ProvingKey{ProvingKey: *p.pk}
	p.pinKeys = os.Getenv("NANOFETCH_GPU_PIN_KEYS") != "0"
	return loadCUDA()
}

func (p *Prover) proveBackend(w witness.Witness) (*g16.Proof, error) {
	cfg, err := icicle.NewConfig(
		icicle.WithBackend(icicle.CUDA),
		icicle.WithDeviceID(0),
		icicle.WithPinKeysToGPU(p.pinKeys),
		icicle.WithProverOptions(proverOptions()...),
	)
	if err != nil {
		return nil, err
	}
	return icicleG16.Prove(p.system, &p.iciclePK, w, cfg)
}

func (p *Prover) Close() { p.iciclePK.FreeGPUResources() }
