# SST adds the shebang and input values before this script.
set -euo pipefail
exec > >(tee /var/log/nanofetch-bootstrap.log) 2>&1

dnf install -y aws-nitro-enclaves-cli-1.5.3-0.amzn2023."$(uname -m)" \
  aws-nitro-enclaves-cli-devel-1.5.3-0.amzn2023."$(uname -m)" docker jq

cat > /etc/nitro_enclaves/allocator.yaml <<CONFIG
---
memory_mib: $NANOFETCH_ENCLAVE_MEMORY_MIB
cpu_count: $NANOFETCH_ENCLAVE_CPUS
CONFIG

systemctl enable --now docker nitro-enclaves-allocator.service amazon-ssm-agent

install -d /opt/nanofetch
cat > /opt/nanofetch/config.env <<CONFIG
NANOFETCH_ARTIFACT_BUCKET=$NANOFETCH_ARTIFACT_BUCKET
NANOFETCH_PARENT_PORT=$NANOFETCH_PARENT_PORT
NANOFETCH_ENCLAVE_CPUS=$NANOFETCH_ENCLAVE_CPUS
NANOFETCH_ENCLAVE_MEMORY_MIB=$NANOFETCH_ENCLAVE_MEMORY_MIB
CONFIG
