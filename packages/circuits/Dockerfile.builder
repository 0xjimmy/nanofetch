FROM golang:1.26.8-bookworm AS build
WORKDIR /work
COPY packages/tee packages/tee
COPY packages/circuits packages/circuits
WORKDIR /work/packages/circuits
ENV CGO_ENABLED=0
RUN go build -trimpath -ldflags="-s -w" -o /out/nitro-proof ./cmd/nitro-proof && \
    GOOS=js GOARCH=wasm go build -trimpath -ldflags="-s -w" -o /out/verify.wasm ./cmd/verify-wasm && \
    cp "$(go env GOROOT)/lib/wasm/wasm_exec.js" /out/
FROM scratch
COPY --from=build /out /release
