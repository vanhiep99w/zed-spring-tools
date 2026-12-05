# Zed Spring Tools Wiki

For developing features in your own checkout: this extension adds Spring Boot intelligence to Zed alongside, not in place of, official Java. Start with the [goals and boundaries](requirements.md) or go straight to the layer you want to change. Specs are drafts for review.

## Local setup

In Zed install the official Java extension, make JDK 21+ visible on the worktree's `PATH` or `JAVA_HOME`, then run **zed: install dev extension** and select this repository root. Open a Spring project **folder**, not a standalone file. Zed provides the runtime Node binary. First use needs the pinned JAR download; a local XML extension is only needed for XML/`pom.xml` routing. For local checks use Rust stable (see `rust-toolchain.toml`) and Node LTS. See [local development](guides/local-development.md) for rebuilds and evidence.

## Find the right owner

| Task | System | Start here |
| --- | --- | --- |
| Trace activation or understand what Java owns | Runtime topology | [Runtime ownership](architecture/overview.md#runtime-ownership) |
| Change settings, file routing or the Spring pin | Rust/WASM adapter | [Language routing and settings](modules/zed-adapter.md#language-routing-and-settings), [Installation and launch](modules/zed-adapter.md#installation-and-launch) |
| Investigate a startup failure, completion, CodeLens or stale inlays | Node coordinator / Spring LSP | [Process and protocol lifecycle](modules/spring-coordinator.md#process-and-protocol-lifecycle), [Editor adaptation](modules/spring-coordinator.md#editor-adaptation) |
| Add a task, debug entry, Structure view or project action | Coordinator project workflows | [Run and debug generation](modules/project-actions.md#run-and-debug-generation), [Generated workspace files](modules/project-actions.md#generated-workspace-files) |
| Change attach, metrics or runtime logger controls | Live-data workflows | [Connection and confirmation](modules/live-data.md#connection-and-confirmation), [Live snapshot and logger changes](modules/live-data.md#live-snapshot-and-logger-changes) |
| Check a feature or prepare a candidate | Local and upstream validation | [Choose the evidence](guides/local-development.md#choose-the-evidence) |

## Rules and evidence gaps

- For agents, start at `AGENTS.md` and the engineering contracts it names; the existing Wiki rule file is `wiki/_rules.md` (currently empty). This Wiki does not replace accepted decisions or release policy.
- The checkout documents dev-extension installation, not a verified Registry-installed lifecycle. Headless CI does not establish desktop support for every tuple. Check the owning spec and the D007 overlay in `docs/capability-inventory.md` before reusing a historical observation. The [development guide](guides/local-development.md#upstream-boundaries) calls out older instructions that no longer match the standalone runtime.
