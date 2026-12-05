FROM rust@sha256:93ce27a88655056a51dbdd8f5f2d7ddc071c7b0070fb288a37b5a285fc83971e AS rust
RUN rustup toolchain install --profile minimal nightly-2026-03-04

FROM amazonlinux@sha256:3d8551cc614021b91b8079a8924cc32b8e95c556da686740db2ac38dec438987 AS build
RUN dnf -y install gcc gcc-c++ make pkgconf-pkg-config xz-devel openssl-devel tar gzip perl && dnf clean all
COPY --from=rust /usr/local/rustup/toolchains/nightly-2026-03-04-x86_64-unknown-linux-gnu /opt/rust
ENV PATH="/opt/rust/bin:${PATH}"
RUN cargo install --locked --root /out --version '=1.0.3' provekit-cli

FROM scratch
COPY --from=build /out/bin/provekit-cli /provekit-cli
