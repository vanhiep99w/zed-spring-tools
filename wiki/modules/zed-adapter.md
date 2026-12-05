---
id: zed-adapter
type: module-design
status: draft
title: Zed adapter and runtime installation
parent: runtime-architecture
depends-on: [spring-coordinator]
source-paths: [src/, extension.toml, languages/, protocol/spring-artifacts.json]
---

## Responsibility

The Rust/WASM adapter is Zed's entrypoint for `spring-tools`. It returns a command to run the [Node coordinator](spring-coordinator.md) and supplies Spring's initialization/workspace configuration. It does not implement Spring analysis or own the Java language.

## Language routing and settings

`extension.toml` attaches Spring to Java, Properties, YAML and XML when those languages are available. XML (including `pom.xml`) needs an installed extension that registers `XML`. Spring Factories and JPA Query Properties are the only language registrations owned here; their distinct IDs select Spring's corresponding document handlers. They reuse the pinned Properties grammar. Do not re-register Java or replace its grammar.

`spring_workspace_configuration` in `src/lib.rs` deep-merges user `lsp."spring-tools".settings` over explicit defaults needed to reproduce upstream client behavior (for example JPQL, bean-injection completion and embedded syntax highlighting). Explicit user values can turn defaults off. A relative `boot-java.common.properties-metadata` path is anchored to the worktree. Spring's embedded tokens also need Zed's own `semantic_tokens` set to `"combined"` or `"full"`; disabling Spring's `boot-java.embedded-syntax-highlighting` preserves other Spring analysis. Spring XML config analysis has a separate opt-in; see the [XML callback limit](spring-coordinator.md#spring-client-callbacks).

## Installation and launch

1. `language_server_command` materializes the bundled Node modules under the extension work directory (`src/runtime.rs`). They are embedded at Rust build time and rewritten when the content differs.
2. `src/artifacts.rs` reuses an installed regular, non-symlink JAR only if size and SHA-256 match. On a miss or mismatch, the Zed download API stages the artifact in the versioned install directory, validates it, then activates it by rename. Download or integrity rejection aborts startup; a validated warm artifact can be used without downloading again.
3. The adapter uses Zed-managed Node, resolves Java from the worktree's `PATH` first and then `JAVA_HOME`, and supplies absolute runtime paths, worktree, host OS and launch settings as arguments. Node verifies the actual Java version before it launches the server.

`protocol/spring-artifacts.json` declares the standalone JAR's exact upstream identity. Read the tag, asset version, URL, size and digest there rather than copying those values. They are distinct from the extension version in `extension.toml`. The download capability, Rust installer, coordinator launch identity and notices must agree; `scripts/check-pin-inventory.mjs` checks the declarations. Zed's download API is separate from the Java proxy configuration.

## Embedded MCP launch option

Off by default. An explicit `boot-java.ai.mcp-server-enabled: true` selects the JAR's embedded web server instead of the non-web launch. An omitted `boot-java.ai.mcp-server-port` uses 50627; 0 requests an ephemeral port, and an invalid value leaves MCP off. This is a launch-time setting; restart the Spring runtime after changing it. The endpoint is upstream's unauthenticated local interface to project information; keep it opt-in and private. Some upstream tools make outbound calls. The extension does not configure an MCP client.

See `src/lib.rs` (`LaunchSettings`), `coordinator/src/main.mjs` (`springArguments`), the embedded MCP evidence in `COMPATIBILITY.md`, and the `embedded-mcp` obligation in `protocol/d007-capability-acceptance.json`.
