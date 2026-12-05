---
id: live-data
type: submodule-design
status: draft
title: Live application data and runtime actions
parent: spring-coordinator
references: [project-actions]
---

## Responsibility

The [coordinator](spring-coordinator.md) adapts Spring's live-process connector to Zed. Spring discovers processes and owns the actual Actuator/JMX data and mutations. The coordinator owns prompts, per-session confirmation state, version-matched editor integration, and the explicitly requested snapshot. It is not a process manager or a new remote connection service.

## Connection and confirmation

The connect/disconnect action asks Spring for available processes and offers the applicable action in Zed. Cancelling the selection dispatches nothing. When connecting, the coordinator registers a waiter by process key *before* calling Spring; a successful command response is not proof of attachment. `sts/liveprocess/connected` updates the session map and resolves the waiter. A timeout is shown as requested but unconfirmed. Disconnect clears confirmed session state when Spring notifies the coordinator. Live lenses and Hover then use Spring's runtime data through the [editor adaptation](spring-coordinator.md#editor-adaptation) path.

The original process key stays in the Spring command; user-facing descriptors redact remote credentials. A declared remote target is not proof of attachment. See the live-data rows of `docs/capability-inventory.md` for evidence by release and mode.

## Automatic local connection

Off unless `boot-java.live-information.automatic-connection.on` is true. When enabled, generated Java debug entries can include reviewable local management/project identity properties (not a remote RMI port). After LSP initialization the coordinator polls Spring's executable-project and live-process lists, connects only one eligible process whose project name matches the worktree's list, and does not guess when no identity or multiple matches are present. An attempted key is not automatically retried while it stays visible; this prevents reconnect churn after manual disconnect. Use the explicit action when matching is ambiguous or an attempt is unconfirmed.

## Live snapshot and logger changes

The snapshot action selects a connected process, requests metric refreshes before fetching heap, non-heap and GC observations, then reads logger levels if available. Missing logger exposure does not discard available metrics. It writes a bounded, timestamped `.zed/spring-live.md`, following the [snapshot ownership checks](project-actions.md#generated-workspace-files). It omits process keys and metric tags, and redacts URL credentials from the displayed process label. Nothing is written if no process is connected or the picker is dismissed. The file is a snapshot, not a continuously updating view.

Changing a logger is a distinct action on the **running process**, not an application config edit. The user chooses a process, logger and level and confirms. Success requires a matching Spring notification for the process, logger and requested level; timeout or disconnect does not imply the change succeeded. Regenerate the snapshot to read the new state.

Evidence: `coordinator/src/main.mjs` (live handlers and normalization), `coordinator/test/coordinator.test.mjs` (ambiguity, timeouts, redaction and foreign-file controls), `LIMITATIONS.md` (tuple limitations).
