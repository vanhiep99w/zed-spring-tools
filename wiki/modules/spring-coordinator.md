---
id: spring-coordinator
type: module-design
status: draft
title: Spring coordinator and LSP adaptation
parent: runtime-architecture
source-paths: [coordinator/src/, coordinator/test/, scripts/run-coordinator-tests.mjs]
---

## Responsibility

The coordinator is a Node ESM process using Node built-ins. It launches and supervises one standalone Spring JVM and mediates stdio LSP between that child and Zed. Ordinary traffic passes through; the coordinator handles selected callbacks and adapts specific editor workflows. It never uses the official Java extension as a data provider.

## Process and protocol lifecycle

- `run` validates the absolute runtime paths and directory worktree, rejects a single-file root instead of guessing its parent, and checks that the chosen JVM reports Java 21 or newer. It spawns without a shell, using the worktree as native cwd. The JVM property `spring.boot.ls.project.dir` uses `.` on Windows to avoid lossy Unicode argv and the exact absolute worktree on POSIX to avoid duplicate alias-based project identities.
- Zed's stdio and the child's stdio each have a bounded Content-Length decoder (`coordinator/src/lsp.mjs`). The child's message handlers are sequenced. Coordinator-originated calls use a session-specific ID namespace; the coordinator consumes their responses rather than forwarding them to the other endpoint. A timed-out Spring request is cancelled and rejected; an editor prompt is also bounded. Explicit workflows acknowledge the editor command before awaiting the user or Spring so the editor does not wait on its own prompt.
- The Java child gets an allowlist of environment keys. Ordinary HTTP proxies and representable `NO_PROXY` rules translate to Java properties; unsupported input fails rather than silently changing routing. Node trust and JVM trust are separate; the coordinator does not install a trust store or pass Node TLS switches to Java. See `README.md` for supported proxy syntax and TLS configuration.
- Zed input end/error, termination signals and child failure enter the close path. It aborts background work, clears request waiters and timers, and kills its own JVM when needed. No watch/restart loop or persisted session state. Child stderr stays off LSP stdout. Normal runs do not write D007 protocol evidence; the [isolated gate](../guides/local-development.md#choose-the-evidence) opts in.

## Spring client callbacks

`sts/project/gav` is optional enrichment of executable-project discovery: one `null` per requested project, not invented coordinates. `sts/javaCodeComplete` returns an empty list because Zed has no public route to ask JDT LS; Spring XML Java type/package value completion is unavailable through this path. This does not mean all Spring XML features are unavailable. The adapter does not opt into JDT classpath callbacks. See `standaloneProjectGavs` and `handleSpringMessage` in `coordinator/src/main.mjs`, and D007.

## Editor adaptation

- **Actions and links.** The coordinator advertises its own commands at initialize and appends contextual actions after filtering malformed Spring action results. Project commands are described in [project actions](project-actions.md); process commands are described in [live data](live-data.md). Web `window/showDocument` requests become a notice with a user-opened link where safe, not a browser launch. Credential-bearing addresses are redacted and unlinked. Unknown file-reveal routes report the limitation rather than claiming navigation succeeded.
- **CodeLens.** Standard lenses are composed with version-matched live lenses from Spring's `sts/highlight`. Recognized VS Code client commands are translated or explained. Data AOT generated-target resolution is serialized: the coordinator captures Spring's actual `window/showDocument` location, uses a cached target only while it exists, and presents it via Zed's native locations command. Document changes/close, build output changes and index updates invalidate targets. The AI-only lens explains the missing Agent API; it does not submit prompts or source to AI.
- **Inlay hints.** The coordinator retains the last nonempty hints over transient re-indexing gaps. It pre-warms recent version-matched requests after a Spring index update, clears stale carry-over on an authoritative empty answer, then asks Zed to refresh. A document close drops its hint and lens state.

Evidence: `coordinator/src/main.mjs`, `coordinator/test/coordinator.test.mjs`, `coordinator/test/lsp.test.mjs`, `docs/code-lens-showcase.md`. The local contract suite is not proof of a Zed click or an upstream server outcome.
