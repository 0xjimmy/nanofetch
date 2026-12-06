ARG SOURCE_DATE_EPOCH=0
FROM golang@sha256:8c4f7ee39e95f12739404475e5be21f2be462ddeb4470eb0f88f5edbd330a375 AS build
WORKDIR /src
ENV CGO_ENABLED=0 GOOS=linux GOARCH=amd64 GOFLAGS="-trimpath -buildvcs=false"
COPY go.mod go.sum ./
RUN go mod download
COPY protocol ./protocol
COPY enclave ./enclave
COPY parent ./parent
COPY verifier ./verifier
RUN go build -tags nitro -ldflags="-s -w -buildid=" -o /out/enclave ./enclave && \
    go build -tags nitro -ldflags="-s -w -buildid=" -o /out/parent ./parent && \
    touch -d @0 /out/enclave /out/parent

# The application ramdisk needs one static file. Its timestamp affects the image measurement.
FROM scratch AS enclave
COPY --from=build /out/enclave /enclave
ENTRYPOINT ["/enclave"]

FROM scratch AS parent
COPY --from=build /out/parent /parent
ENTRYPOINT ["/parent"]
