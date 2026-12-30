FROM golang:1.26.8-bookworm AS build
WORKDIR /work/packages/circuits
COPY packages/circuits/go.mod packages/circuits/go.sum ./
RUN go mod download
COPY packages/circuits/ ./
RUN CGO_ENABLED=0 go build -mod=readonly -buildvcs=false -trimpath -ldflags="-s -w" -o /out/nitro-prover ./cmd/prover
FROM scratch
COPY --from=build /out /release
