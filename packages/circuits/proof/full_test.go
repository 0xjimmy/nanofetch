package proof

import (
	"os"
	"testing"

	"github.com/0xjimmy/nanofetch/packages/circuits/relation"
	"github.com/consensys/gnark-crypto/ecc"
	"github.com/consensys/gnark/constraint"
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/frontend/cs/r1cs"
)

func TestRegistrationCircuitProfile(t *testing.T) {
	if testing.Short() || os.Getenv("NANOFETCH_COMPILE_REGISTRATION") != "1" {
		t.Skip("set NANOFETCH_COMPILE_REGISTRATION=1 on a prover host")
	}
	system, err := frontend.Compile(ecc.BLS12_381.ScalarField(), r1cs.NewBuilder, &relation.Circuit{}, frontend.WithCapacity(1<<23))
	if err != nil {
		t.Fatal(err)
	}
	n := system.GetNbConstraints()
	domain := ecc.NextPowerOfTwo(uint64(n))
	public := system.GetNbPublicVariables() - 1
	c := system.GetCommitments().(constraint.Groth16Commitments)
	t.Logf("constraints=%d domain=%d public=%d commitments=%d", n, domain, public, len(c))
	if n >= 1<<23 || domain != 1<<23 || public != 2 || len(c) != 1 ||
		c[0].NbPublicCommitted != 0 || len(c[0].PublicAndCommitmentCommitted) != 0 || len(c[0].PrivateCommitted) == 0 {
		t.Fatal("unexpected registration profile")
	}
}
