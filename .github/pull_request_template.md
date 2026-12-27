<!--
Title: a Conventional Commit, e.g. `fix(ship): keep the preflight bound to its worker`.
Breaking changes: `feat!:` / `fix!:` in the title plus a `BREAKING CHANGE:` footer.
-->

## What And Why

<!-- What changed, and the problem it solves. Link issues: `Closes #123`. -->

## How It Was Verified

<!-- Commands you ran and what they printed; before/after screenshots for UI changes. -->

## Checklist

- [ ] Frontend gates pass (`AGENTS.md`, Gates): `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm exec biome ci .`, `pnpm test:coverage`, `pnpm test:browser`, `pnpm build` and `pnpm build:web`, `pnpm check:compiler` (and with `NAPI_RS_FORCE_WASI=true`), `pnpm check:raw-oklch`, `pnpm check:first-screen`, `pnpm exec knip --treat-config-hints-as-errors`, `pnpm test:e2e --shuffle --project=chromium --project=web --project=webkit --project=web-webkit`, `pnpm build:site`
- [ ] Rust gates pass: `cargo fmt --all --check`, `cargo clippy --workspace --all-targets --locked -- -D warnings`, `cargo test --workspace --locked --all-targets`, `cargo test --locked --doc -p swarm-core -p swarmd`, `RUSTDOCFLAGS="-D warnings" cargo doc --no-deps --locked -p swarm-core -p swarmd`, `cargo deny check`, and no `tauri` crate in `cargo tree -p swarm-core` or `cargo tree -p swarmd`
- [ ] If `.github/` changed, workflow gates pass: `actionlint`, `bash .github/scripts/verify-updater-manifest.test.sh`, `bash .github/scripts/install-with-retry.test.sh`, `zizmor .github`
- [ ] New behavior and every bug fix come with a test
- [ ] New or changed Tauri commands, events or `swarmd` frames are documented in `docs/api.md`
- [ ] New public Rust items have `///` docs; lints are silenced only with `#[expect(..., reason = "...")]`
- [ ] House rules (`AGENTS.md`): exact pins, pnpm only, `parking_lot` locks, no blocking work on Tokio workers, no manual `useMemo`/`useCallback`/`memo`/`forwardRef`, `#` subpath imports, OKLCH colors, Title Case UI strings
- [ ] Docs and `CHANGELOG.md` are updated where behavior changed
