---
id: runtime-architecture
type: architecture-design
status: draft
title: Standalone runtime architecture
parent: spring-tools
implements: [spring-tools]
---

## Runtime ownership

Zed starts and routes to two independent language servers for Java. This extension does not start, configure, or query the official Java server.

```text
Zed ── public Java extension integration ── JDT LS / Java debugger
    └─ Spring Tools Rust/WASM adapter (Zed extension API)
        └─ starts Node coordinator ── LSP over stdio ── standalone Spring JVM
                                                        └─ Maven/Gradle model + Jandex index
```

The [adapter](../modules/zed-adapter.md) owns language routing, Zed settings and runtime installation. The [coordinator](../modules/spring-coordinator.md) supervises the JVM and adapts Spring messages to public editor surfaces. Upstream Spring owns project discovery and Spring-domain answers; the coordinator does not build a parallel classpath model. For example, a Properties buffer is dispatched with Spring's properties language ID, its completion request passes through Node to the JVM, and Zed consumes the resulting completion list without querying JDT LS. Java buffers can also receive ordinary Java results independently.

## Decisions and boundaries

- **D007** (`docs/decisions/007-standalone-spring-publishing-boundary.md`) removes the Registry publishing dependency on sibling-extension internals. No reading the Java work directory or proxy routes, calling its private localhost endpoint, injecting a bridge, or using retired Java commands even as fallback. The official Java extension is still needed for the Java editor/debugger experience, not for Spring to acquire its project classpath. Opening a Java file first is not a Spring project-discovery prerequisite.
- **D005** (`docs/decisions/005-lsp-first-capability-delivery.md`) selects native LSP, tasks and DAP so features can work without a custom editor build or competing Java language registration. Code Actions are the general command surface; CodeLens is a contextual companion. Neither a custom dashboard nor private Zed APIs are part of the design. See [editor adaptation](../modules/spring-coordinator.md#editor-adaptation) and [workspace outputs](../modules/project-actions.md).
- Runtime code and the downloaded JAR are installed in this extension's work directory. LSP state is scoped to a coordinator session. [Workspace output](../modules/project-actions.md#generated-workspace-files) is separate, user-visible state; generated tasks/debug entries are consumed by Zed and the Java debugger, not executed by the coordinator.

Read older ADRs and `spikes/` as historical evidence where they conflict with D007, not as implementation templates. Do not confuse the isolated acceptance harness with product startup.
