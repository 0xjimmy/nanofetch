#!/usr/bin/env bash
# systemd restarts this process if the named enclave exits.
set -euo pipefail
id=$(nitro-cli run-enclave --enclave-name nanofetch --eif-path /opt/nanofetch/enclave.eif \
  --enclave-cid 16 --cpu-count "$NANOFETCH_ENCLAVE_CPUS" --memory "$NANOFETCH_ENCLAVE_MEMORY_MIB" | jq -er .EnclaveID)
while nitro-cli describe-enclaves | jq -e --arg id "$id" 'any(.[]; .EnclaveID == $id and .State == "RUNNING")' >/dev/null; do
  sleep 2
done
exit 1
