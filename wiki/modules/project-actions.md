---
id: project-actions
type: submodule-design
status: draft
title: Project actions and generated workspace files
parent: spring-coordinator
---

## Responsibility

These [coordinator](spring-coordinator.md) workflows turn Spring-discovered project data into reviewable Zed tasks, Java debug entries, and a Structure snapshot. Spring provides domain data; the coordinator owns the user selection and file generation. Zed and its official Java debugger own execution.

## Run and debug generation

1. The Java Code Action **Spring Boot: Configure run/debug for a project…** dispatches `zed-spring-tools.configure-boot-run`. The coordinator acknowledges the command and queries `sts/spring-boot/executableBootProjects`. One project is selected directly; several require a bounded picker or “All projects.” No result or a dismissed picker writes nothing.
2. The coordinator derives a worktree-relative cwd, prefers a native build wrapper beside the project build file, and falls back to the corresponding tool on `PATH` if a build file is present. It generates Maven `spring-boot:run` or Gradle `bootRun` tasks and a Java `launch` configuration with editable `vmArgs`, `args` and `env`. Unsupported build detection skips the run entries. See [live data](live-data.md#automatic-local-connection) for the optional debug metadata.
3. Zed reads the generated entries when the user chooses to run or debug; generation launches nothing. Profile discovery uses `application-<profile>.*` filenames and YAML activation declarations. This is best-effort, not a full Spring profile evaluator; it adds up to eight profile variants per project and reports omissions.

Spring-originated build commands use the same task route instead of launching Maven/Gradle inside the JVM, where output and cancellation are not exposed to the user. The coordinator checks the build path, tool and goal tokens before writing a task. The pinned release has no caller of the Gradle build callback; this is separate from generated Gradle `bootRun`. A wrapper higher in the tree is not substituted.

## Generated workspace files

- **Tasks and debug.** The writer owns labelled entries in `.zed/tasks.json` and `.zed/debug.json`, not the files as a whole. It creates a config on demand or reserializes an existing comment-free array, replacing only entries in the generator's selected label scope. A build-task write replaces only that build label; a run/debug refresh replaces the prior generated run/debug entries in the respective file. Preserve other entries; formatting may change. Comments or an unsupported shape produce a `*.zed-spring-tools.json` sidecar for manual merge. Review generated diffs before running or committing them.
- **Markdown snapshots.** **Spring Boot: Generate or refresh Structure document** asks Spring for refreshed logical structure and writes a bounded hierarchy with worktree-local source links to `.zed/spring-structure.md`. Open it in Zed; regenerate it when source changes, or use Project Symbols for search. Both this and the [Live snapshot](live-data.md#live-snapshot-and-logger-changes) check a generated-file marker and recheck ownership after awaiting Spring. They decline foreign or symlink targets and a symlinked `.zed` directory. These are opt-in outputs, not a daemon-maintained index or an instruction to change `.gitignore`.

## Other project actions

Properties/YAML conversion picks a non-colliding sibling target and asks Spring to create it via Zed's workspace edit; the original is kept. A shared metadata reload reports success only when Spring confirms the reload. For Modulith refresh, Spring lists eligible projects, the coordinator selects one via Zed, and Spring owns metadata generation, findings and outcome notices. The documented standalone Gradle model points Modulith at `bin` rather than Gradle's compiled classes, so Maven is the current evidenced path for Modulith metadata/violations.

The Boot upgrade is Spring-owned and forwarded for a workspace edit, not implemented as a coordinator text rewrite. The pinned server supports same-major/minor Maven patch upgrades only and requires existing Maven user settings; the coordinator makes failures visible, but never creates that settings file. Use the version-validation quick fix rather than the Maven inlay hint's unsupported click command.

Evidence: `coordinator/src/main.mjs` (command handlers, `detectBuildTool`, `writeMergedConfig`), `coordinator/test/coordinator.test.mjs`, and the standalone/desktop split in `docs/d007-zed-desktop-validation.md`. For Windows, native wrapper selection is checked headlessly; Zed-integrated task execution remains unverified. Multi-project Gradle selection is not established by the single-project gate.
