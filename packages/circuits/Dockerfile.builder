FROM golang:1.26-bookworm AS builder
WORKDIR /work
RUN curl -fLsS --retry 3 https://github.com/jqlang/jq/releases/download/jq-1.8.1/jq-linux-amd64 -o /usr/local/bin/jq && \
    echo '020468de7539ce70ef1bceaf7cde2e8c4f2ca6c3afb84642aabc5c97d9fc2a0d  /usr/local/bin/jq' | sha256sum -c - && \
    chmod +x /usr/local/bin/jq
RUN curl -fLsS --retry 3 https://github.com/noir-lang/noir/releases/download/v1.0.0/noir-x86_64-unknown-linux-musl.tar.gz -o /tmp/noir.tgz && \
    echo '4574920052e483b5fb66ab8b892f27ed2be715b8be884b161c4d68b9f7dcabbe  /tmp/noir.tgz' | sha256sum -c - && \
    tar -C /usr/local/bin -xzf /tmp/noir.tgz
RUN curl -fLsS --retry 3 https://github.com/AztecProtocol/aztec-packages/releases/download/v6.0.0/barretenberg-amd64-linux.tar.gz -o /tmp/bb.tgz && \
    echo '6a310ede6457cf47e6dcf11f8d6b59dd709328c272a70c03afb1417c5a798b67  /tmp/bb.tgz' | sha256sum -c - && \
    tar -C /usr/local/bin -xzf /tmp/bb.tgz bb
COPY packages/tee packages/tee
COPY packages/circuits/Nargo.toml packages/circuits/go.mod packages/circuits/go.sum packages/circuits/prepare.sh packages/circuits/
COPY packages/circuits/chain packages/circuits/chain
COPY packages/circuits/observation packages/circuits/observation
COPY packages/circuits/common packages/circuits/common
COPY packages/circuits/cmd packages/circuits/cmd
COPY packages/circuits/evm packages/circuits/evm
COPY packages/circuits/internal packages/circuits/internal
RUN bash packages/circuits/prepare.sh /release

FROM scratch
COPY --from=builder /release /release
CMD ["/release/nitro-proof"]
