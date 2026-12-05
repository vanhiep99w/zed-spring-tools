# Local development and validation

## Iterate on a local feature

Use the [setup and ownership routes](../quickstart.md) first. Pick one outcome and begin with a repository fixture: `tests/fixtures/spring-boot-basic/` for rich Maven editor behavior, `tests/fixtures/spring-boot-gradle/` for the Gradle comparison, or `tests/fixtures/spring-codelens-showcase/` to exercise CodeLens. Use the paired Modulith fixtures for that boundary; their intentional violation and model differences are test inputs, not examples of a supported setup on both tools. Work in a disposable copy for generated files or build changes.

1. For coordinator or config behavior, add or adjust the narrow contract test and run the repo's test entrypoint from the root:
   ```sh
   node scripts/run-coordinator-tests.mjs
   ```
   This enumerates the Node tests and runs native platform probes. On Windows it substitutes native probes for selected POSIX-fixture tests. The Node suite uses the built-in test runner; there is no npm install step.
2. For adapter/WASM changes, use the matching local CI checks from `.github/workflows/ci.yml`:
   ```sh
   cargo fmt --check
   cargo clippy --all-targets --all-features -- -D warnings
   cargo test --locked
   cargo build --locked --release --target wasm32-wasip2
   ```
3. Rebuild/reinstall the dev extension in Zed when it needs to pick up source changes. **A Cargo build alone does not replace the root `extension.wasm` that Zed loads.** The coordinator sources are embedded in the WASM, so a Node-only change also needs a fresh dev-extension build before desktop testing. For a first manual check, open a fixture folder and request a genuine Spring property completion. If interested in a generated task, inspect the file first and run it explicitly to check the outcome; file existence alone proves only generation.

## Choose the evidence

| Question | Check | What it does not establish |
| --- | --- | --- |
| Does our adapter or coordinator meet its contract? | Rust checks, Node tests and the native probes above; `node scripts/check-pin-inventory.mjs` for a pin change. | Editor behavior or upstream analysis. |
| Does the pinned Spring runtime answer on a native host? | `scripts/spring-runtime-smoke.mjs` via `.github/workflows/platform-validation.yml`, with the six native tuples and a separate Linux x86_64 JDK 21 floor. See `docs/platform-validation.md`. | Zed desktop behavior or Registry lifecycle. |
| Does the real server retain a Spring-domain outcome? | `scripts/d007-standalone-capability-regression.mjs` drives the pinned JVM with fixture requests and produces the standalone evidence for D007. | Zed routing, Java-extension coexistence and actual editor UI integration. |
| Does the candidate work as a Zed dev extension? | Follow `docs/d007-zed-desktop-validation.md` for the exact-HEAD, isolated macOS gate. It combines standalone evidence with Zed process/coexistence and editor probes, validates the two generated run commands by executing them outside Zed, exercises a Maven debug launch inside Zed, checks warm/offline and corrupt-artifact recovery, and rejects Spring error-level notices. | Registry lifecycle or desktop coverage on other tuples. |

Record the tested revision and actual host/Zed/Java/JDK/Spring/build-tool tuple as applicable. Do not treat a mock, an earlier candidate, or a static `currentClaim` in `protocol/d007-capability-acceptance.json` as a passing outcome. That JSON declares evidence obligations; an exact-candidate summary records the result. See `docs/capability-inventory.md` for the accepted D007 baseline and how it relates to historical evidence.

## Upstream boundaries

Local feature experimentation does not require Registry preparation. If proposing a PR, use `CONTRIBUTING.md` and the declared policy in `.github/merge-gate-policy.json`. At this checkout the Rust/coordinator docs-only allowlist in `.github/workflows/ci.yml` does not include `wiki/**`. Platform applicability is a separate decision. Check the actual workflow rather than assuming all documentation skips product checks.

For a runtime pin refresh, follow the review and evidence intent in `docs/pinned-release-refresh-gate.md` but resolve its older VSIX/per-entry digest and bridge steps against **D007** and the [actual installer](../modules/zed-adapter.md#installation-and-launch). Do not use `scripts/prepare-local-poc.mjs` as the current acceptance path: it stages Java private runtime assets for an earlier PoC. The current isolated desktop harness instead installs the exact candidate and waits for both real servers to materialize.

Upstream publication and promotion are separate from tests: `docs/preview-release-gate.md` owns the exact-candidate, security and real Registry install/restart/offline/uninstall gates. No green local or CI check authorizes publication. The live state of the Registry submission is not established by this checkout.
