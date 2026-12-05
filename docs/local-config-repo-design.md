# Navigate Spring config in a local Git checkout

**Status: local implementation candidate; Zed desktop validation pending.**
This draft does not change the capability inventory or authorize a release-scope
change.

## Goal and scope

From a Spring property reference in a Java annotation in Zed, find its
configuration declarations in a separately cloned config repository and jump
to the selected file and line. This works from local files without Git
operations, network calls, or a running Config Server. It shows
where a key is declared, not the value Spring Boot uses at runtime.

## Select the config repo

Open the common parent in Zed as one worktree:

```text
workspace/
├── .zed/settings.json
├── payment-service/
└── config-repo/
```

In `workspace/.zed/settings.json`, set the `configRepo` path:

```json
{
  "lsp": {
    "spring-tools": {
      "settings": {
        "zed-spring-tools": {
          "configRepo": "config-repo"
        }
      }
    }
  }
}
```

Resolve this path from the **worktree root**, not from the service module or
from `.zed/`. Search within the configured checkout and follow only the owning
service's explicit local imports as described below. Reject paths that resolve
outside the worktree, including via symlinks; do not scan sibling or unrelated
directories to guess where the repo is. If the setting is missing or
the path is invalid, explain how to fix it. A folder picker and cross-worktree
lookup remain out of scope.

The optional `configSearchPaths` array in the same `zed-spring-tools` settings
object selects repo-relative subdirectories. The repo root is always searched.
If the setting is omitted, it defaults to `["{application}"]`. To search both
`orders-service/` and `dev/orders-service/` (for example), set:

```json
{
  "configRepo": "config-repo",
  "configSearchPaths": ["{application}", "{profile}/{application}"]
}
```

`{application}` is the saved `spring.application.name`. `{profile}` is
expanded for each selected local profile. Use placeholders as whole directory
segments; arbitrary wildcards, `{label}`, and external paths are not accepted.
This setting does not read or change Config Server's `git.search-paths`.

## Find a declaration

Hold **Ctrl** on Linux/Windows or **Cmd** on macOS and click the existing key
inside a supported annotation, for example `@Value("${payment.timeout}")`.
**Go to Definition** also works from the cursor. The coordinator returns
standard LSP definition locations: one match opens the file directly, and Zed
presents multiple matches in its native Definitions view. This is not a completion menu. Zed owns the presentation and
may open a tab instead of showing an inline list under the key.

Native definition lookup uses the literal profiles resolved from saved config
or searches base files when none are known. It never prompts during hover. When
there is no local match or the lookup cannot complete, ordinary language-server
definition handling remains available.

1. **Spring Boot: Find config declaration** remains available as an explicit
   Code Action for profile selection, a file/line picker, and diagnostics.
   Opening a file alone does not trigger either lookup.
2. Read `spring.application.name` and `spring.profiles.active` from the owning
   service module's `application.properties`, `application.yml`, or
   `application.yaml`. Accept comma-separated and indexed/list active profiles,
   `spring.profiles.include`, profile groups, and a literal
   `spring.profiles.default` if no active setting was declared. If no literal
   profiles are known, the Code Action can offer discovered profiles or a
   base-files-only lookup. Do not assume saved profiles override environment or
   Run/Debug arguments, or choose between conflicting metadata definitions.
3. Search the repo root and the configured subdirectories. In each directory,
   look for `application.*`, `<name>.*`, and their `-<profile>` variants. Here
   `.*` means `.properties`, `.yml`, or `.yaml`. A service directory can use
   e.g. `application-dev.yml` or `payment-service-dev.yml`. Do not scan unrelated
   directories recursively or follow symlinks.
4. Treat a dotted Properties key and the equivalent nested YAML key as the
   same property, while retaining the original file and line for navigation.
   If there is one match, open that location. If there are several, show each
   repo-relative path and line; do not mark any match as the
   effective runtime value. Distinguish no matching key from a lookup that
   could not complete (for example, invalid config or an unreadable file).

Both sides support **all three extensions** independently for saved UTF-8
files. YAML block mappings, block lists of scalars or mappings, and
single-line lists of scalars are supported; list elements have
keys such as `payment.endpoints[0].url`. The reader is not a general YAML
implementation: anchors, aliases, merge keys, and inline mappings are out of
scope. Profile selectors support names, lists, and `!`, `&`, `|` expressions
with parentheses. Cloud-platform activation is not inferred.

Local `spring.config.import` accepts an explicitly named relative
`.properties`, `.yml`, or `.yaml` file and its profile variants. The path is
relative to the declaring file and must stay within its service or the config
repo. `optional:` missing imports are skipped; a missing required supported
import reports an incomplete lookup. Cycles are deduplicated. Absolute paths,
URI schemes (`file:`, `classpath:`, `configserver:`, `configtree:`, `env:`),
placeholders in import paths, and external runtime sources are not followed.
There is no legacy `bootstrap.*` or automatic runtime location resolution.

For example,
`spring.application.name=payment-service` in the service's
`application.properties` can lead to the flat `config-repo/payment-service-dev.yml`
layout or the per-service `config-repo/payment-service/application-dev.yml` layout:

```yaml
payment:
  timeout: 3s
```

Searching `payment.timeout` opens the `timeout:` line. The reverse direction
must also work: the service uses `application.yaml` and the config repo uses
`payment-service-uat.properties` containing `payment.timeout=5s`.

## Supported Java annotation references

Native lookup recognizes Spring annotation names from imports (including Spring
wildcard imports) or fully qualified names, not from bare name matching alone.
It recognizes a direct string literal or a flat array of string literals in
these attributes. The positional argument is treated as `value`.

| Annotation | Attributes that accept `${key}` for native lookup |
| --- | --- |
| `@Value` | `value` |
| `@FeignClient` | `name`, `value` (alias for `name`), `url`, `path` |
| `@RequestMapping`, `@GetMapping`, `@PostMapping`, `@PutMapping`, `@PatchMapping`, `@DeleteMapping` | `value`, `path` |
| `@Scheduled` | `cron`, `zone`, `fixedDelayString`, `fixedRateString`, `initialDelayString` |
| `@KafkaListener` | `topics`, `groupId` |
| `@RabbitListener` | `queues` |
| `@JmsListener` | `destination` |
| `@PropertySource` | `value` (find the placeholder's config key, not the named resource) |

Annotations can span lines. Embedded placeholders, multiple placeholders in
a string, and simple literal defaults work. For example:

```java
@FeignClient(
    name = "payment-service",
    url = "${clients.payment.base-url}",
    path = "${clients.payment.base-path:/internal}"
)
interface PaymentClient {
    @GetMapping(path = "${api.version:/v1}/${api.payments.path}/{id}")
    Payment get(@PathVariable("id") long id);
}
```

Each `${...}` key is a separate target. The default (`/v1`) and the HTTP
path variable (`{id}`) are not config keys. **Go to Symbol in Project** searches
Spring's endpoint index; config navigation follows a key to local declarations
without sending a request. The separate API-implementation action below uses
both sources to find local controller methods.

For custom annotations or attributes outside the native list, use **Spring
Boot: Find config declaration** on a `${key}` inside a direct literal. This is
an explicit lookup, not an assertion that the annotation resolves Spring
placeholders. Ordinary Java strings outside annotations, comments, text blocks,
concatenation, constants used as arguments, SpEL, escaped placeholders, and
nested placeholders are not recognized. This is source recognition, not Java
symbol resolution or runtime evaluation.

### Literal Boot config references (no `${...}`)

- `@ConfigurationProperties(prefix = "clients.payment")` (or its `value`
  alias) finds descendant declarations such as `clients.payment.base-url` and
  `clients.payment[0].url`, not `clients.payment-other`. It does not reconstruct
  the binder's relaxed naming or map declarations to individual Java fields.
- `@ConditionalOnProperty(prefix = "payment", name = {"enabled", "audit"})`
  finds the exact `payment.enabled` or `payment.audit` key at the respective
  name. At `prefix`, it offers both keys. `value` is an alias for `name`; an
  absent prefix leaves the names unchanged. This does not evaluate the condition.

Native lookup accepts at most 64 declarations; if there are more, it falls
back to normal LSP handling without offering a partial list. The explicit
Code Action can offer up to 256 declarations; narrow the key or search paths
if that limit is exceeded.

## Go from a Feign method to its controller

Open the calling and receiving modules in the **same Zed worktree** and wait
for Spring to index their Java sources. **Ctrl/Cmd-click the method name in a
`@FeignClient` interface** to jump to its confirmed controller. For example,
the Feign method above can match an indexed `GET /internal/v1/payments/{id}`
and open the controller's method name. Ctrl/Cmd-click on a placeholder still
means **go to the config declaration**. Ordinary Java symbols are unchanged.

If there is no confirmed link, open **Spring Boot: Go to API implementation**
from Code Actions at the Feign method name or mapping annotation. The action
can explain a missing match or display config provenance for candidates.
Modifier-hover does not show notices or prompt to choose a candidate.

### Keyboard shortcut

On the Feign method name, use Zed's **Go to Implementation** action. For a
shortcut closer than the default function-key binding, open **zed: open keymap**
and add this entry to the user keymap array:

```json
{
  "context": "Editor && extension == java",
  "bindings": {
    "alt-g": "editor::GoToImplementation"
  }
}
```

`Alt+G` opens a single confirmed controller or shows multiple confirmed
locations in Zed's native results view. If the match is incomplete, use the
Code Action to review candidates and config files. The keyboard action keeps
ordinary Java implementation navigation outside supported Feign declarations.
Ctrl+Shift-click (Cmd+Shift-click on macOS) remains Zed's **Go to Type Definition**
gesture; it is not an alias for this feature.

### Route matching

- This is a source search, not an HTTP call. It asks the same Spring
  `workspace/symbol` index used by Project Symbols for route candidates; it
  does not send config values to the index. It checks the actual source at the
  indexed location to distinguish controller mappings from other Feign methods.
- It supports direct `@GetMapping`, `@PostMapping`, `@PutMapping`, `@PatchMapping`
  and `@DeleteMapping` on Feign/controller methods, a single literal `path` or
  `value`, class-level controller `@RequestMapping`, and simple `{variable}`
  segments. It combines the Feign annotation's URL path (if present), `path`,
  and method path. The controller's local `server.servlet.context-path` or
  `spring.webflux.base-path` is prepended for matching; a nonliteral prefix or
  conflicting servlet and WebFlux prefixes cannot be confirmed. Gateway
  rewrites use the explicit rule below. Method-level generic `@RequestMapping`,
  custom/composed or inherited mappings, route patterns, header/media
  conditions, and Java call-site resolution are not modeled.
- For placeholders it uses the configured local checkout, allowed imports and
  the owning service's saved `application.*` files, filtered by its literal
  profiles, independently on the caller and controller sides. No runtime
  precedence is inferred. A literal fallback is used only if the key has no
  local declaration. Identical values collapse. Multiple conflicting keys
  vary together only within a single config document; no cross-product is
  guessed for conflicts split across documents.
- A single confirmed method opens directly. For a Feign client without a URL,
  the service name confirms a match to local `spring.application.name`. If
  Feign specifies a URL, the name alone does **not** confirm the target: an
  explicit gateway rule can confirm it, or a plain HTTP loopback URL can be
  corroborated by an agreed `server.port` in saved service config with no
  incompatible bind/TLS settings. This is local source evidence, not a probe
  of the running process. With multiple matches, the chooser shows the
  method, path, controller, service and local config provenance. Unmatched
  variants or an unconfirmed destination require an explicit choice, even
  if only one path match remains. With no match, search in **Go to Symbol in
  Project**.
- The action requests standard LSP `window/showDocument`. If Zed does not open
  the file, the notice gives the worktree-relative file and line rather than
  claiming a jump. No editor files are modified and no remote URL is opened.

### Declare a gateway rewrite in Zed

Add `apiGatewayRoutes` under the same `zed-spring-tools` settings object in
`.zed/settings.json`. `configRepo` is optional for this route search; saved
service config is read even when there is no separate checkout.

```json
{
  "lsp": {
    "spring-tools": {
      "settings": {
        "zed-spring-tools": {
          "apiGatewayRoutes": [
            {
              "origin": "https://gateway.example.test",
              "externalPrefix": "/edge/payments",
              "service": "payments-service",
              "internalPrefix": "/app"
            }
          ]
        }
      }
    }
  }
}
```

For a Feign call to `https://gateway.example.test/edge/payments/status/{id}`,
this rule replaces `/edge/payments` with `/app` and searches only the indexed
service whose literal `spring.application.name` is `payments-service`. If that
service has `server.servlet.context-path=/app`, its `@GetMapping("/status/{id}")`
matches `/app/status/{id}`. Keep any context path in the rewritten **wire path**;
the extension uses the context path to expand the controller side, not to
rewrite the gateway a second time. Omit `internalPrefix` to just strip the
external prefix.

Rules match the Feign annotation URL's **origin** (scheme, host and port) and
literal path segments, using the longest matching prefix. An origin has no
credentials, query, fragment or base path. `/edge/payments` does not match
`/edge/payments-v2`. Duplicate origin/prefix pairs are rejected. A known
gateway with no matching rule, or a matching rule whose service has no
indexed controller, does not fall back to a controller from a different
service with the same path. For direct URLs, use the Code Action to review
unconfirmed route candidates, or declare an identity rule for the URL origin
with `externalPrefix: "/"` and omit `internalPrefix` to leave the path unchanged.
These rules are editor-only; Spring gateway config is not read or changed and
no HTTP request is sent.

## Boundaries

- Read the current local checkout, including saved local edits. It may be on
  a different branch or commit from what Config Server serves. Do not clone,
  fetch, switch branches, modify files, cache values on disk, or log values.
- Use public LSP `textDocument/definition` for native navigation and
  `window/showDocument` for the explicit Code Action, in line with
  [D005](decisions/005-lsp-first-capability-delivery.md) and
  [D007](decisions/007-standalone-spring-publishing-boundary.md). If Zed
  declines the Code Action's `window/showDocument` request, show the filename
  and line without claiming the file opened. Do not use private Java-extension
  transport.
- Treat a later **Config Server lookup** as separate work. Its purpose would be
  to show which property sources the server returned for an application,
  profile, and optional label (a branch, tag, or commit), not to reproduce the
  complete runtime environment of the app. The remote profile may be set
  explicitly by `spring.cloud.config.profile`. Any remote lookup must be an
  explicit action against a user-approved server; a URL from project files
  alone is not approval. Do not persist or log the response, display secret
  values, or add enterprise authentication as part of this local MVP.

## Acceptance checks for implementation

| Scenario | Expected result |
| --- | --- |
| Service uses Properties with `dev`; config repo uses `.yml` | Open Zed's actual `timeout:` line in `payment-service-dev.yml` for `payment.timeout`. |
| Service uses `.yaml` with `uat`; config repo uses Properties | Open the `payment.timeout` line in `payment-service-uat.properties`. |
| Repeat with the other YAML extension on both sides | `.yml` and `.yaml` both work in the service and in the config repo. |
| Key exists in both base and selected-profile files | Ctrl/Cmd-click returns both definitions and the Code Action offers both file/line choices. No runtime-winner claim, no unrelated profile files. |
| Root and `<name>/` both contain `application-dev.yml` | Include both locations with distinct repo-relative labels. Ignore sibling and deeper folders; reject a symlinked service directory. |
| Profile is a placeholder and no other literal profiles are known | Native definitions search base files without prompting. The Code Action can ask for a profile or search base files only. |
| Multiple literal profiles activate a profile group and an expression | Include the relevant variants and activated documents without listing unrelated sources. |
| A relative import declares an indexed YAML key | Return its actual file and line; reject imports that escape the local boundary. |
| Multiline `@FeignClient` and a Mapping path with two config placeholders and `{id}` | Each key opens its own declaration; the Java path variable and the default literal do not get native config links. |
| `@Scheduled`, Kafka array entries, Rabbit/JMS destinations or `@PropertySource` locations contain placeholders | Both navigation routes recognize the supported attributes and only look up the selected key. |
| A custom annotation contains a direct `${key}` | Offer explicit Code Action lookup without overriding native definition. |
| `@ConfigurationProperties` prefix and `@ConditionalOnProperty` literal names | Return only segment descendants or the exact joined condition keys, respectively. |
| Feign and controller use local route placeholders; two declarations agree | Resolve both sides using the correct local service/profile and open the one indexed controller method. |
| Feign route variants identify different controllers | Offer both method/path targets with local config provenance. A unique route-only match with an unconfirmed service name still requires user confirmation. |
| Gateway rewrites `/edge/payments/status` to `/app/status` while two services expose `/status` | Match the target service named in the rule and its local `/app` context path. If the explicit destination is unavailable, do not suggest the other service. |
| Gateway origin uses another port, the path prefix is only a string prefix, or the rule is duplicated | Match only a unique literal segment prefix at the exact origin, or report the unsupported route without a jump. |
| Feign caller changed, config is incomplete, or Spring only indexed a client rather than a controller | Do not jump to a stale, fabricated or client-side target. |
| Ctrl/Cmd-click on a Feign method, a config placeholder, and an ordinary Java symbol | Underline the Feign method name and return confirmed controller locations, link the placeholder to config, and preserve ordinary Java routing. Unconfirmed matches do not prompt during hover. |
| Go to Implementation at a Feign method and at an ordinary Java declaration | Return confirmed controller locations for Feign; preserve normal language-server routing for Java. Cancelled requests do not navigate. |
| Direct Feign URL points to another local service, or lacks corroborating port evidence | Do not trust the Feign name over the explicit URL. Return the service with the corroborated loopback port or require confirmation. |
| An unrelated module has unsupported config, or the index includes more than 128 unrelated route sources | Do not suppress the confirmed controller. Filter simple indexed routes first and apply source limits only to candidates. |
| More than 32 Java buffers open while the Feign document is edited | Keep the live buffer snapshot until close; use its unsaved method positions. |
| Cursor is on the annotation name, a fallback literal, or a regular Java symbol | Preserve normal definition routing rather than creating a config link. |
| Setting missing, path outside worktree, unreadable config, or unknown key | Show the relevant diagnostic. Do not access paths outside the worktree or treat an incomplete lookup as no match. |
| Network unavailable; worktree checked before and after lookup | Navigation still works; no files are written or changed. |

Use parser and LSP tests for the contract and a Zed desktop check for the
actual modifier-click, Code Action, and file/line navigation. The protocol
checks do not establish desktop presentation.
