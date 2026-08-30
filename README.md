# CKB Interim Pool Engineering Handoff

This package specifies a conventional, operator-custodied Nervos CKB mining pool intended to launch before the federated on-chain Community Pool is ready.

## Goal

Ship a reliable public CKB PPLNS pool quickly by extending the proven `ckb-stratum-proxy` mining path, while deliberately keeping interfaces compatible with the later `community-pool` architecture.

## Core decision

- Centralized accounting and custody for the interim release.
- Multi-region Stratum + local CKB-node edges for low latency.
- Difficulty-weighted PPLNS.
- No custom on-chain payout lock, SMT settlement, operator quorum, federation mesh, or trustless payout mechanism in this interim system.
- All monetary amounts use shannons/integers internally; never floating-point for balances.
- The mining/share engine is designed to migrate into Community Pool later with settlement replaced rather than rewritten.

## Package contents

- `docs/interim-pool/01-PRODUCT-SPEC.md` — scope, behavior, user-facing requirements.
- `docs/interim-pool/02-ARCHITECTURE.md` — services, trust boundaries, edge/control-plane topology.
- `docs/interim-pool/03-STRATUM-AND-SHARES.md` — miner sessions, vardiff, share validation, stale/duplicate handling.
- `docs/interim-pool/04-PPLNS-AND-PAYOUTS.md` — accounting, block lifecycle, maturity, balances and payouts.
- `docs/interim-pool/05-DATA-MODEL-AND-API.md` — PostgreSQL schema and internal/public APIs.
- `docs/interim-pool/06-MULTIREGION-OPS-SECURITY.md` — regional deployment, security, failure handling, observability.
- `docs/interim-pool/07-TEST-AND-ACCEPTANCE.md` — unit/integration/soak/testnet/mainnet acceptance gates.
- `docs/interim-pool/08-COMMUNITY-POOL-MIGRATION.md` — reuse boundary and future migration.
- `docs/interim-pool/09-IMPLEMENTATION-PLAN.md` — phased build sequence for an agent.
- `agent/CODING_AGENT_PROMPT.md` — surgical build prompt.
- `agent/DECISIONS.md` — fixed architectural decisions and non-goals.

## Intended placement

Drop this folder into the root of the working repository. The coding agent should read `agent/CODING_AGENT_PROMPT.md` first, then the numbered specifications in order.

## Running deployment

The live pool runs as **systemd units owned by dedicated system users**, off pinned
deploy trees under `/opt` — never out of a developer checkout, so that editing `src/`
can never load half-finished code into a service holding real miner funds.

| Unit | Tree | Listens on |
|---|---|---|
| `pool-wallet.service` | `/opt/wyltek-pool` | metrics `127.0.0.1:9102` |
| `pool-ingest.service` | `/opt/wyltek-pool` | metrics `127.0.0.1:9101` |
| `pool-edge@<region>.service` | `/opt/wyltek-pool` | stratum `:3333`, stats `127.0.0.1:8082` |
| `pool-api.service` | `/opt/wyltek-pool-api` | `127.0.0.1:8083` |
| `pool-admin.service` | `/opt/wyltek-pool` | `127.0.0.1:8085` — **disabled by default** |

Unit templates live in `deploy/systemd/`. Host-specific values (real database URL,
ports, node RPC) belong in a systemd **drop-in** at
`/etc/systemd/system/<unit>.d/host.conf`, never edited into the shipped unit.

`pool-admin` wraps `poolctl` and can release held payouts, so it is installed but not
enabled. Enable it deliberately: `systemctl enable --now pool-admin.service`.

### Dependency ordering

The database and message bus are **Docker containers**, not `postgresql.service` or
`nats.service`, so an `After=` on those names is a silent no-op. Each unit instead
declares `After/Requires=docker.service`, gates startup on the real port with an
`ExecStartPre` wait, and sets `StartLimitBurst` so a genuinely missing dependency
fails **visibly** instead of restarting forever. Containers must also carry a restart
policy (`--restart unless-stopped`); without one, a `docker-ce` package upgrade
restarts containerd and they never come back.

### Ports

The API listens on **8083, not 8080**. Three files must agree: `POOL_API_PORT` in
`deploy/systemd/pool-api.service`, the ingress port in `deploy/proxy/cloudflared.yml`,
and the host port in `deploy/docker-compose.yml`.

## Security note for public readers

- This is an **operator-custodied** pool (v1). No trust-minimized guarantees.
- All monetary amounts are integer shannons; accounting is a double-entry
  ledger with conservation checks.
- TLS material (`deploy/gen-nats-tls.sh` output) is generated per
  deployment and never committed. Payout private keys live only on the
  payout host. The CKB node RPC is private-network only.
- `deploy/pg-test.sh`/`deploy/nats-test.sh`/`deploy/ckb-dev-test.sh` spin
  up local dev containers with throwaway credentials and publish on all
  interfaces. They are for development only and **must not back a live pool.**
- Data-plane services must not be reachable off-host. A production deployment
  binds PostgreSQL and NATS to `127.0.0.1` (or a private network), replaces all
  default credentials with generated ones, and enables the NATS mTLS path
  (`deploy/gen-nats-tls.sh`, wired in `deploy/systemd/pool-ingest.service`).
  NATS authentication is the load-bearing one: share events are ingested from
  that stream, so an unauthenticated bus lets any peer that can reach it publish
  forged shares. Stratum (`:3333`) is the only listener intended to be public.
- Verify with `ss -ltn` after any deployment change: only the stratum port
  should appear on `0.0.0.0`.

## Upstream references reviewed

- https://github.com/toastmanAu/ckb-stratum-proxy
- https://github.com/toastmanAu/community-pool
- https://docs.nervos.org/docs/getting-started/rpcs

The repository review was performed against the public repository state visible on 2026-08-12.
