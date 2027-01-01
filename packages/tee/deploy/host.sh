# SST supplies the role, artifact digests and SSM parameter name. Do not trace commands.
umask 077
install -d -m 755 /opt/nanofetch/release
cd /opt/nanofetch/release
while read -r hash file; do
  aws s3 cp --only-show-errors "$source_uri/$file" "$file"
  printf '%s  %s\n' "$hash" "$file" | sha256sum --check --status
  chmod 444 "$file"
done <<< "$checks"

cat >/usr/local/sbin/nanofetch-credential <<'SCRIPT'
#!/bin/bash
set -euo pipefail
umask 077
value=$(aws ssm get-parameter --region "$1" --name "$2" --with-decryption --query Parameter.Value --output text)
[[ $value =~ ^[0-9a-f]{64}$ ]]
printf '%s=%s\n' "$3" "$value" > /run/nanofetch.env
SCRIPT
chmod 700 /usr/local/sbin/nanofetch-credential
if [[ $role == Collector ]]; then
  dnf install -y aws-nitro-enclaves-cli
  printf -- '---\nmemory_mib: %s\ncpu_count: %s\n' "$memory" "$cpus" >/etc/nitro_enclaves/allocator.yaml
  systemctl enable --now nitro-enclaves-allocator.service
  cat >/etc/systemd/system/nanofetch-enclave.service <<UNIT
[Unit]
Requires=nitro-enclaves-allocator.service
After=nitro-enclaves-allocator.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/bin/nitro-cli run-enclave --cpu-count $cpus --memory $memory --enclave-cid 16 --eif-path /opt/nanofetch/release/collector.eif
ExecStop=/usr/bin/nitro-cli terminate-enclave --all
[Install]
WantedBy=multi-user.target
UNIT
  imds=http://169.254.169.254/latest
  token=$(curl -fsS -X PUT "$imds/api/token" -H 'X-aws-ec2-metadata-token-ttl-seconds: 30')
  replica=$(curl -fsS -H "X-aws-ec2-metadata-token: $token" "$imds/meta-data/instance-id")
  [[ $replica =~ ^i-[0-9a-f]{17}$ ]]
  extra="Environment=NANOFETCH_REPLICA_ID=$replica NANOFETCH_PARENT_ADDR=10.42.1.10"
  after=nanofetch-enclave.service
  binary=nanofetch-parent
  args=
  variable=NANOFETCH_COLLECTOR_TOKEN
else
  binary=nitro-prover
  args="serve --listen 0.0.0.0:8081 --dir /opt/nanofetch/release --manifest-digest $manifest"
  extra="RuntimeMaxSec=1200"
  if [[ ${runner:-gnark-cpu} == gnark-icicle ]]; then
    [[ -s icicle-backend.tar.gz ]]
    rm -rf backend
    install -d -m 755 backend backend/cuda backend/bls12_381 backend/bls12_381/cuda
    libs=(libicicle_{device,field_bls12_381,curve_bls12_381}.so cuda/libicicle_backend_cuda_device.so
      bls12_381/cuda/libicicle_backend_cuda_{field,curve}_bls12_381.so)
    (umask 022 && tar --no-same-owner --no-same-permissions -xzf icicle-backend.tar.gz -C backend "${libs[@]}")
    for lib in "${libs[@]}"; do
      [[ -f backend/$lib && -s backend/$lib && ! -L backend/$lib ]]
      chmod 444 "backend/$lib"
    done
    extra+=$'\nEnvironment=NANOFETCH_GPU_PIN_KEYS=1 ICICLE_MSM_MAX_WINDOW=13'
    extra+=" LD_LIBRARY_PATH=$PWD/backend:$PWD/backend/cuda:$PWD/backend/bls12_381/cuda ICICLE_BACKEND_INSTALL_DIR=$PWD/backend"
  fi
  after=
  variable=NANOFETCH_PROVER_TOKEN
fi
chmod 555 "$binary"
cat >/etc/systemd/system/nanofetch.service <<UNIT
[Unit]
Wants=network-online.target
After=network-online.target $after
Requires=$after
[Service]
DynamicUser=yes
WorkingDirectory=/opt/nanofetch/release
ExecStartPre=+/usr/local/sbin/nanofetch-credential $AWS_DEFAULT_REGION $parameter $variable
EnvironmentFile=-/run/nanofetch.env
ExecStart=/opt/nanofetch/release/$binary $args
$extra
Restart=on-failure
RestartSec=5
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
NoNewPrivileges=yes
LimitCORE=0
CapabilityBoundingSet=
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_VSOCK
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now nanofetch.service
