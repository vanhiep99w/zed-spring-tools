---
id: spring-tools
type: goal-and-requirements
status: draft
title: "Zed Spring Tools: goals and boundaries"
---

## Goal

Bring Spring Boot development outcomes to stock Zed: project-aware editing, navigation, diagnostics, quick fixes, and selected build and live-app workflows. The goal is equivalent outcomes where practical, not a copy of the VS Code UI. For personal changes, start with the outcome and the layer that owns it rather than adding another editor integration.

## Scope

- **Composition, not Java replacement.** The official Java extension keeps Java language and debugger ownership. Spring analysis is delegated to Spring Tools upstream. See [runtime ownership](architecture/overview.md#runtime-ownership).
- **LSP first.** Use Zed's standard editor surfaces before adding a new route. Generated Structure and Live files are explicit, regenerable alternatives for data that needs a hierarchy or table. A missing public API is a limitation, not a reason to revive private transport.
- **Implementation and support are different claims.** `docs/capability-inventory.md` owns per-outcome evidence, `COMPATIBILITY.md` names observed tuples, and `LIMITATIONS.md` records constraints. Use the D007 overlay when reading pre-standalone observations. [Choose the relevant check](guides/local-development.md#choose-the-evidence) before broadening a claim.

The intent and rationale above are recorded in `README.md`, `docs/decisions/005-lsp-first-capability-delivery.md` (delivery), and `docs/decisions/007-standalone-spring-publishing-boundary.md` (runtime). The checkout documents development-extension use; it does not establish a successful Registry-installed lifecycle.
