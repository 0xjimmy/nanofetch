# Collector, prover and operating cost

[Research guide](README.md) · [Session renewal](../gateway.md#session-renewal) · [Release tests](../implementation.md#release-tests)

Keep one small collector running. Start a separate prover before each session renewal.
Release it as soon as the gateway has verified and stored the proof. A ready collector can sign for any admitted policy.
The default 24-hour lifetime starts at the signed Nitro timestamp.

## Collector

Start with a Linux `c6g.large` Spot parent in `us-east-1`. Test `c8a.large` as the x86 alternative.
Both have two cores and 4 GiB of memory. Try one core and 512 MiB for Nitro. Reserve the other core for the parent.
Check [Nitro support](https://docs.aws.amazon.com/enclaves/latest/user/nitro-enclave.html) and
[CPU allocation](https://docs.aws.amazon.com/enclaves/latest/user/cmd-nitro-run-enclave.html) for each host.
Use this split only with one thread per core. Test `c8a.xlarge` if the smaller hosts miss the latency or throughput target.

The [loader](../../scripts/nf/config.ts) checks the architecture and reserves one full core for the parent.
The [stack](../../sst.config.ts) checks the reservation against the EC2 instance type and selects the AMI.
Use matching binaries and an enclave image for the collector architecture.
Release each image with its own measurements and verifier pins. Keep the signing secret only in enclave memory.

### IPv4 and IPv6

Follow the [collector network rules](../architecture.md#collector-network). Keep public IPv4 for outbound connections.
On 19 December 2026, the 18 configured feeds used four hosts.
Local, Google and Cloudflare DNS checks returned IPv4 addresses and no IPv6 addresses for all four.

- `api.binance.com`
- `fapi.binance.com`
- `api.hyperliquid.xyz`
- `mainnet.zklighter.elliot.ai`

An [IPv6 egress gateway](https://docs.aws.amazon.com/vpc/latest/userguide/egress-only-internet-gateway.html) alone cannot reach those IPv4 addresses.
Repeat DNS and connection tests from the deployment region. Remove public IPv4 only after all required destinations work
over IPv6 or a lower-cost relay. Keep address filtering on the relay and TLS inside the enclave.

## Prover selection

Use [native gnark on CPU](proving.md#runner-comparison) as the local baseline.
Compile once and load the verified release key before requesting boot evidence.
The external prover can see the private attestation. It never receives the BLS secret or response data.
Use a larger local parent if the evidence must stay on that host.

| Trial | What to measure |
| --- | --- |
| [CPU](https://docs.aws.amazon.com/ec2/latest/instancetypes/co.html) | Start with `c8a.8xlarge` (32 cores, 64 GiB). Repeat on `c8a.16xlarge` (64 cores, 128 GiB). Vary worker count and measure scaling. |
| [GPU](https://docs.aws.amazon.com/ec2/latest/instancetypes/ac.html) | Repeat the L4 tests on `g6.xlarge` and `g6.2xlarge`. Compare CPU and GPU on each host. Include device startup and transfers. |
| [Cloudflare Containers](https://developers.cloudflare.com/containers/platform/limits/) | Test a cold load and repeated proofs on `standard-4` (four vCPUs, 12 GiB, 20 GB disk). Apply the real memory limit. |

Use gnark's [experimental ICICLE backend](https://github.com/Consensys/gnark/blob/v0.16.5/backend/accelerated/icicle/doc.go)
for the GPU trial. Import the same key, including commitment bases. Time device loading separately.
Check that the GPU ran the intended operations. Record CPU fallback explicitly.

A [Worker](https://developers.cloudflare.com/workers/platform/limits/) has 128 MB per isolate.
One vector of 8,388,608 field elements at 32 bytes each needs 256 MiB. Keep proving outside Workers.
Measure Worker verification separately. The four-core laptop prover peaked at 10.09 GiB with a resident key.
The Go memory limit was soft. Setup alone peaked at 12.26 GiB. Prepare parameters elsewhere.
A Container still needs to pass cold loading, memory and latency tests.

### Selection rule

1. Fix the real witness set, circuit, key, transcript, proof codec and acceptance tests.
   Replay every proof independently. Reject any runner that fails a positive or negative check.
2. Measure at least 100 warm attempts per candidate. Randomize the document order.
   Record sample count, failures, timeouts, p50, p95, peak host and device memory, transaction bytes and gas.
   Report failed attempts separately and include retries in the renewal time and cost.
3. Select the available runner with the lowest [ready prover p95](README.md#timing-contract) among those that pass verification.
   If results overlap across repeats, prefer lower cold latency, then lower cost.
4. Report the measured p95 and any gap above five seconds. A miss alone does not block release.
   Keep all Nitro and commitment checks. Size the renewal margin from measured end-to-end latency.

### NVIDIA L4 results

Verified warm proofs with `ICICLE_MSM_MAX_WINDOW=13` (W13) took 4.75 seconds on `g6.xlarge` and 4.71 seconds on `g6.2xlarge`.
ICICLE v3.2.2 uses window 16 by default. That window causes an illegal memory access on Ada Lovelace (`sm_89`).
The prover defaults to 13 when the variable is unset or empty and rejects values outside `1..15`.

These warm samples exclude startup and do not establish p95.
The local 12-worker CPU mean was 23.63 seconds. A four-core warm proof took 42.69 seconds.
The [older AWS timing](proving.md#what-the-timers-measure) used a different curve.
Use the same host and inputs to measure the GPU speedup.

## Latency experiment

- **Cold renewal.** Start the timer when the scheduler requests capacity. Record queueing, boot, image validation,
  key load, attestation, evidence transfer, solving, proving, verification and storage. Measure confirmation on each chain separately.
- **Service.** Test a new policy on a ready session, a result hit, a cold boot, simultaneous buyers and scheduled work.
  Measure through consumer verification. Compare p95 with three seconds for a fresh result and one second for a hit.
  Report the gap to the [one-second fresh goal](README.md#timing-contract).
- **Failure.** Withhold Spot capacity. Interrupt the prover, then repeat with collector loss.
  Test the [default On-Demand fallback](../gateway.md#capacity-loss). Repeat with Spot only.
  Confirm termination, lease rejection, quota release and recovery. Record missed observations and the longest gap.
- **Renewal margin.** Allow for a slow launch, verification, one retry, publication and chain confirmation.
  Set the start time from observed end-to-end latency. Never extend an expired session to cover a delay.

## Cost model

These estimates use Linux in `us-east-1` and USD. The [AWS Spot feed](https://spot-price.s3.amazonaws.com/spot.json)
gave the following regional rates on 19 December 2026 at 08:16 UTC.
[Spot prices](https://aws.amazon.com/ec2/spot/pricing/) vary by zone. A listed price does not reserve capacity.

| Collector | Spot per hour | Compute for 730 h | AWS monthly estimate | With Workers Paid |
| --- | ---: | ---: | ---: | ---: |
| `c6g.large` | 0.0212 | 15.48 | 22.08 | 27.08 |
| `c8a.large` | 0.0364 | 26.57 | 33.17 | 38.17 |
| `c8a.xlarge` | 0.0742 | 54.17 | 60.77 | 65.77 |

The estimate includes one collector, one [public IPv4 address](https://aws.amazon.com/vpc/pricing/) at USD 0.005 per hour,
30 GB of [gp3](https://aws.amazon.com/ebs/pricing/) at USD 0.08 per GB-month and a temporary prover.
The last column adds one [Workers Paid plan](https://developers.cloudflare.com/workers/platform/pricing/) at USD 5.

For a worked example, use the GPU candidate at USD 0.7001 per Spot hour.
Assume one daily renewal for 31 days with **90 billed seconds each** including boot, key load, proof and shutdown.
Temporary prover compute costs about USD 0.54, less than USD 1 per month under these assumptions.
This is a cost assumption. Replace it with the selected runner's actual billed time and rate.

```text
proverHours = launches * billedSeconds / 3600
proverUSD   = proverHours * (hourlyRate + 0.005 + 50 * 0.08 / 730)
awsUSD      = 730 * (collectorHourlyRate + 0.005) + 30 * 0.08 + proverUSD
```

The temporary prover adds about USD 0.55 per month including IPv4 and 50 GB of temporary gp3.
The [stack](../../sst.config.ts) provisions 16 GB for the collector and 100 GB for the prover. Adjust the storage estimates for that layout.
At five minutes per launch, the Arm example rises to USD 23.36 for AWS, or USD 28.36 with Workers Paid.

The table assumes Spot fills every request. By default, the scheduler can use one On-Demand prover per renewal.
At the 18 December 2026 planning rate of USD 0.97760 per On-Demand hour, a 90-second run costs USD 0.0244 in compute.
Replacing an unfilled Spot request adds about USD 0.0069. A failed running attempt can add its own charges.
Check [On-Demand rates](https://aws.amazon.com/ec2/pricing/on-demand/) before deployment.

One replica needs at least 31 sessions to cover 730 hours from a new boot at the default TTL.
Add sessions for overlap, restarts and replicas. Policies share the session.
Include idle time when comparing actual bills.
Budget separately for API Gateway requests, Lambda invocations and runtime, [registration on each chain](signatures.md#draft-registry-tests),
data transfer, retained artifacts, operations, logs, redundancy, payment fees and taxes.
