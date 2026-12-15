# Deployment and native releases

Moved verbatim from the root `AGENTS.md`; the rules below are unchanged and binding.

Port `8080`, domain `api.allo.you`, ECR `oxy/allo`. Built from the `linux/arm64`
Dockerfile in `packages/backend/`. `.github/workflows/deploy-aws.yml` is the only
deployment. `server.ts` defaults to `4140` for local dev; ECS injects `PORT=8080`.

**The deploy DOES apply migrations, in both phases.** `deploy-aws.yml` passes
`RUN_MIGRATIONS: "true"` and two explicit commands — `--phase=pre` before the
rollout and `--phase=post` after it — each a one-shot ECS task running
`db:migrate --target-database=allo`. So merging a schema change ships it.
(`deploy-ecs-image.sh:17` still defaults `RUN_MIGRATIONS` to `false`; that is the
script's default for callers that do not set it, not this workflow's behaviour.)

What this buys is the whole point of the `-- oxy:deploy-phase=` marker every
generated `.sql` carries: `pre` is additive and lands while the OLD image is
still serving, `post` drops and narrows and lands only once the new one has
rolled. A migration whose marker is wrong is therefore applied at the wrong side
of the rollout rather than merely mislabelled.

**The boot gate knows the contract.** In production `server.ts` refuses to
start while a `pre` migration is pending and tolerates a pending `post` one
with a warning (`src/runtime/migrationGate.ts`), because during the rollout the
`post` one-shot has not run yet by design. The first platform release measured
the other behaviour: every new task died on the pending `0005` (post), ECS
rolled back, and the `post` one-shot never ran.

**The Key Transparency directory.** The image's `kt` stage builds `allo-kt`
(`packages/engine/kt`, on `rust:1.100.1-alpine3.23` pinned by digest) into
`/usr/local/bin/allo-kt` (`ALLO_KT_BIN`); the server runs it as its child
process. Its two keys, `/oxy/allo/ALLO_KT_VRF_KEY` and
`/oxy/allo/ALLO_KT_SIGNING_KEY` (SecureString, 32 random bytes in base64), are
created by `deploy-aws.yml` itself, once: `put-parameter` without `--overwrite`,
the value from `/dev/urandom` through a 0600 file, never logged. A later release
keeps them (ParameterAlreadyExists). Never rotate or overwrite them: every
signed epoch and every client's pinned log key depends on them. The release
wires both into the task definition (`TASK_SECRET_OVERRIDES_JSON`); without them
the directory is off and `/v1/kt/*` answers `unavailable`.

**The switch's clean cut (ADR 0003, 2.4).** Migration `0016_switch_clean_cut`
(`pre`) deletes the old system's rows: instances, key packages, conversations
and everything under them, history offers, backups, statuses, calls, blobs, and
the (still empty) device directory and KT epochs. The pre-rollout one-shot runs
`db:clean-cut --mode=gate` before the migrator: it prints the dry run (rows per
table) and refuses while 0016 is pending and would delete rows, so the release
stops before anything is migrated or rolled. After reading that dry run in the
job log, the owner's yes is `Deploy to AWS` dispatched on `main` with
`clean_cut: approve`: the same one-shot prints the counts again and the migrator
deletes them, before the new image rolls. Once 0016 is applied every release
passes the gate. `bun run db:clean-cut --target-database=allo --mode=report`
is the dry run alone. Not reversible: the deleted rows are gone (only the
owner's tests lived there).

**The app (docs/allo-bloom-app.md).** The web app is `deploy-web.yml`: after CI passes on main it builds `packages/frontend`
(`deploy/web/build.sh`, pure Bloom, against the Bloom commit `packages/frontend/bloom.pin` names and oxy's `main`, the engine's wasm from the same commit) and uploads the
Worker `allo-frontend` on allo.you (`deploy/web/wrangler.toml`); nothing is released until the repository variable
`BLOOM_WEB_DEPLOY` is `true`, and `wrangler rollback --name allo-frontend` goes back a version. Android is `android-release.yml`, on
its own (a push that touches the app, a daily cron when the Bloom pin or oxy moved, or a dispatch; Bloom at the pinned commit; the version computed from the last
`android-native-v*` tag, Play's `beta` track, never production): oxy's reusable workflow with the `bloom-native` builder, `you.allo.app` signed with the ecosystem key, its version and
build from `bloom.json`'s `app` (above the Expo app's 2.2.0, 2002000). There is no OTA: a Bloom native app has no JavaScript bundle.
