# The PIN vault's realms: deployment design

Status: design and drafts only, 2026-12-11 (ADR 0003 phase 0). **Nothing here exists or is created**: every
account, key, server and DNS name below waits for the owner's approval and goes through oxy-infra's runbook.
The drafts are `infra/vault-realms/` (Terraform for the AWS realms, a `wrangler.draft.toml` for Cloudflare);
they move to oxy-infra once approved.

## Why not Juicebox's own realms

Phase 0 checked Juicebox against its repositories (ADR 0003, decision log, 2026-12-11):

| Piece | State | Use for Allo |
| --- | --- | --- |
| Client SDK (`juicebox-sdk`, MIT, Rust core) | Tag 0.3.7 (2026-08-01); only Android crash fixes since 2025; Juicebox Systems shut down (2024) | Its protocol crates (`oprf`, `secret_sharing`, `noise`, `marshalling`, `realm` API), not its binaries: its Android `.so` alone is 10.5 MB for arm64. The client runs inside `allo-engine` (sans-I/O; HTTP is Bloom's) |
| Software realm (Go, **AGPL-3.0**) | Last commit 2024-08-14; DynamoDB, Bigtable or Mongo | Not run: no hardware protection, unmaintained, AGPL |
| HSM realm (Rust, **AGPL-3.0**) | Last commit 2024-08-15; "no active work" (maintainer, 2025-12-25); needs at least 5 Entrust nShield Solo XC with CodeSafe, a key ceremony, and GCP Bigtable/Pub/Sub | Not deployable on AWS Nitro or Cloudflare; not run |
| Audit | None published | Ours, phase 8 |

So the protocol stays Juicebox's (revision 7: OPRF over a PIN stretched with Argon2id, the secret split into
shares, a guess counter per realm), and the realms are **ours**: one realm implementation in Rust, written on the
SDK's MIT crates (never the AGPL realms' code), built twice: inside AWS Nitro Enclaves (R1, R2) and as a Cloudflare
Worker (R3).

## The three realms

| Realm | Where | Protection | Account |
| --- | --- | --- | --- |
| R1 | AWS Nitro Enclaves, eu-west-1, three hosts in three zones | Hardware-isolated enclave; the sealing key opens only for the attested image | A new AWS account, "Oxy Vault R1", outside Oxy's production account, its own root and operators |
| R2 | AWS Nitro Enclaves, eu-central-1, three hosts in three zones | Same | A second new AWS account, "Oxy Vault R2", different operators from R1 |
| R3 | Cloudflare Workers + Durable Objects | Software (operator and platform diversity) | A Cloudflare account separate from Oxy's production one |

Threshold 2 of 3: **any recovery includes R1 or R2**, so neither Oxy's production AWS nor Cloudflare alone can
try PINs offline. While all three are operated by Oxy, the product says so (ADR 0003, 3.3); an independent operator
for R3 (or a fourth realm) is the next step.

## Inside a Nitro realm

```
client ──TLS──► NLB (TCP passthrough) ──► host (socat, no keys) ──vsock──► enclave
                                                                           │ realm process (Rust)
                                                                           │ Noise NK session ends here
                                                                           ├─► KMS (Decrypt only with attestation: PCR0, PCR8)
                                                                           └─► DynamoDB (sealed records, conditional writes)
```

- **The enclave is the realm.** It holds the realm's OPRF and Noise keys (generated inside, sealed by KMS), opens
  each record, counts guesses, and answers. The host has no SSH, no SSM, no key: it starts the signed image and
  forwards bytes.
- **Attestation.** The client's realm configuration carries the realm's Noise public key (Juicebox's
  `public_key`); the key is generated in the enclave and published with the attestation document that binds it to
  PCR0 (the image) and PCR8 (the signing certificate). The image is a reproducible build of a tagged release, so
  anyone can rebuild it and compare PCR0. KMS's key policy lets only that image decrypt.
- **Records.** One row per user record: the share, the OPRF key's per-record material, the guess count and the
  registration version, sealed (AES-256-GCM under a KMS data key) inside the enclave. Point-in-time recovery is off
  on purpose: a restore is a rollback.
- **Rollback.** Nitro has no monotonic counter, so an operator who restores an older row would hand back used
  guesses. Each realm keeps a Merkle tree over its records whose root lives **only in the memory of its three
  enclaves** (a small Raft group over the peer port); a record is accepted only if it proves into the current root.
  Losing all three enclaves of a realm at once loses that realm's records: recovery then needs the other two realms
  (threshold 2), and the devices re-register lazily. This is the part the external audit (phase 8) reviews first.
- **Logs and metrics** carry no record id, no user id and no timing finer than a minute.

## R3 on Cloudflare

The same realm crate compiled to wasm for Workers. One Durable Object per record (single writer, atomic
read-modify-write of the guess counter, SQLite storage). It adds a different platform and account, not hardware
protection.

## Tokens: how a realm knows the caller

Juicebox realms authenticate a request with a JWT per realm, signed by the tenant (Allo):
`iss = allo`, `sub` = an opaque record id (an HMAC of the Oxy account id under a key the realms never see),
`aud` = the realm id, `kid = allo:<version>`, at most 1 hour, **EdDSA**: the realms hold only Allo's public key.
Allo's backend gains one additive route, `POST /v1/vault/tokens` (Oxy session, rate-limited per account), which
returns one token per realm. The signing key lives in Allo's secrets (ECS), rotated by `kid`.

## Sizing and cost (estimate, on-demand prices, to confirm)

| Item | Per realm | Note |
| --- | --- | --- |
| 3 × c6a.xlarge (2 vCPU to the enclave) | about USD 330/month | Graviton (c7g) once the image builds for arm64 |
| NLB, endpoints, DynamoDB on demand, KMS | about USD 60/month at launch volume | Registrations and recoveries are rare events |
| R3 Workers + Durable Objects | under USD 30/month | Paid plan |

About USD 800 a month for the three at launch.

## What the owner approves and creates

Nothing is created until each line is approved:

1. **Two new AWS accounts** in the Organization ("Oxy Vault R1", "Oxy Vault R2"), each with its own root
   (hardware MFA, sealed), and **who operates each** (two different people or teams; none with Oxy production
   admin).
2. In each: the Terraform state bucket, the enclave image bucket, an Amazon Linux 2023 AMI choice, and the
   service quota for three c6a.xlarge.
3. **A Cloudflare account** for R3, separate from Oxy's production account, and its operator.
4. **DNS names** for the three realms (for example `r1.vault.allo.you`, `r2.vault.allo.you`, `r3.vault.allo.you`).
5. **The release signing key** for the enclave image (PCR8) and where it is kept (an HSM-backed KMS key in a third
   account, or an offline key); and the place PCR0 values are published (a page and a signed git tag).
6. **Allo's token signing key** (Ed25519) in Allo's ECS secrets, and the additive route `POST /v1/vault/tokens`.
7. **An independent operator** for R3 later (a partner or a foundation), when the owner chooses one.
8. **The external audit** (phase 8) covering the realm code, the attestation flow and the rollback design.
9. The monthly cost above.
