import fs from "node:fs";
import { ConfigLookupError, createRouteConfigReader, readWorktreeJava } from "./config-repo.mjs";
import { controllerMethodAtSymbol } from "./java-config-references.mjs";

const MAX_VARIANTS = 12;
const MAX_PATH = 384;
const MAX_TARGETS = 48;
const MAX_SYMBOLS = 3000;
const MAX_SOURCES = 128;
const MAX_SOURCE_UNITS = 4 * 1024 * 1024;
const MAX_GATEWAY_RULES = 32;
const SERVICE_NAME = /^[\w.-]{1,128}$/;
const CONTEXT_KEYS = ["server.servlet.context-path", "spring.webflux.base-path"];
const LOCAL_ENDPOINT_KEYS = new Set(["server.port", "server.address", "server.ssl.enabled", "server.ssl.bundle",
  "server.ssl.key-store", "server.ssl.certificate", "server.ssl.certificate-private-key"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

function compileTemplate(text) {
  if (text.length > MAX_PATH || /[#\\\r\n]/.test(text)) throw new ConfigLookupError("This route uses an unsupported path or expression.");
  const parts = [];
  let next = 0;
  for (const match of text.matchAll(/\$\{([\w.\-\[\]]{1,256})(?::([^{}]*))?\}/g)) {
    parts.push(text.slice(next, match.index), { key: match[1], fallback: match[2] });
    next = match.index + match[0].length;
  }
  parts.push(text.slice(next));
  if (parts.some((part) => typeof part === "string" && part.includes("${"))) {
    throw new ConfigLookupError("Nested or invalid property placeholders are not supported in route lookup.");
  }
  return parts;
}

function bindings(templates, load, extraKeys = []) {
  const keys = new Set([...extraKeys, ...templates.flat().filter((part) => typeof part !== "string").map(({ key }) => key)]);
  if (keys.size === 0) return [{ values: new Map(), files: [] }];
  if (keys.size > 12) throw new ConfigLookupError("This route uses too many config keys.");
  const documents = load(keys);
  const unique = new Map([...keys].map((key) => [key, new Set()]));
  for (const doc of documents) {
    for (const [key, value] of doc.values) unique.get(key).add(value);
  }
  const conflicts = [...unique].filter(([, values]) => values.size > 1).map(([key]) => key);
  const consensus = new Map([...unique].flatMap(([key, values]) => values.size === 1 ? [[key, values.values().next().value]] : []));
  if (conflicts.length === 0) return [{ values: consensus, files: documents.map(({ file }) => file) }];
  // Only vary keys together when one config document declares them together.
  // Consensus keys can be shared; no file precedence or Cartesian product.
  const variants = new Map();
  for (const doc of documents) {
    if (!conflicts.some((key) => doc.values.has(key))) continue;
    if (!conflicts.every((key) => doc.values.has(key))) {
      throw new ConfigLookupError("Conflicting route keys are split across config documents. Narrow the local config selection.");
    }
    const selected = conflicts.map((key) => doc.values.get(key));
    const id = JSON.stringify(selected);
    if (!variants.has(id)) variants.set(id, { values: new Map([...consensus, ...doc.values]), files: [] });
    variants.get(id).files.push(doc.file);
    if (variants.size > MAX_VARIANTS) throw new ConfigLookupError("Too many local route variants. Narrow the local config selection.");
  }
  return [...variants.values()];
}

function render(parts, values) {
  const text = parts.map((part) => {
    if (typeof part === "string") return part;
    const value = values.get(part.key) ?? part.fallback;
    if (value === undefined || value.includes("${") || value.includes("#{")) {
      throw new ConfigLookupError(`No literal local value is available for ${part.key}.`);
    }
    return value;
  }).join("");
  if (text.length > MAX_PATH) throw new ConfigLookupError("A local route value is too long.");
  return text;
}

function httpBase(text) {
  if (!text) return { origin: undefined, pathname: "" };
  let url;
  try { url = new URL(text); } catch { /* Report a fixed message below. */ }
  const raw = /^https?:\/\/[^/\s?#]+(\/[^\s?#]*)?$/i.exec(text);
  if (!raw || !url || url.username || url.password || (raw[1] ?? "/") !== url.pathname) {
    throw new ConfigLookupError("The Feign URL is not a plain HTTP(S) base URL. No network lookup was made.");
  }
  return url;
}

function composePath(...parts) {
  let path = "";
  for (const part of parts.filter(Boolean)) {
    // Only remove one joining slash; an interior double slash is unsupported.
    path = `${path.replace(/\/$/, "")}/${part.replace(/^\//, "")}`;
  }
  path ||= "/";
  const shape = path.replace(/\{[\w-]+\}/g, "{}");
  if (path.length > MAX_PATH || path.includes("//") || /(?:^|\/)\.{1,2}(?:\/|$)/.test(path) ||
      !/^[\w./~\-]*$/.test(shape.replace(/\{\}/g, "")) || /\{\}/.test(path)) {
    throw new ConfigLookupError("Only literal route paths and simple path variables are supported.");
  }
  return { path, shape };
}

function literalPrefix(prefix) {
  if (typeof prefix !== "string" || !prefix.startsWith("/") || /[{}]/.test(prefix)) {
    throw new ConfigLookupError("Route prefixes must be literal paths starting with /.");
  }
  return composePath(prefix).path.replace(/\/$/, "");
}

function gatewayRules(config) {
  if (config === undefined) return [];
  if (!Array.isArray(config) || config.length > MAX_GATEWAY_RULES) {
    throw new ConfigLookupError(`apiGatewayRoutes must be an array of at most ${MAX_GATEWAY_RULES} rules.`);
  }
  const seen = new Set();
  const rules = config.map((item, index) => {
    try {
      if (!item || typeof item !== "object" || Array.isArray(item) ||
          Object.keys(item).some((key) => !["origin", "externalPrefix", "service", "internalPrefix"].includes(key)) ||
          typeof item.service !== "string" || !SERVICE_NAME.test(item.service) ||
          typeof item.origin !== "string" || item.origin.length > MAX_PATH) throw new Error();
      const url = httpBase(item.origin);
      if (!url.origin || url.pathname !== "/") throw new Error();
      const external = literalPrefix(item.externalPrefix);
      const internal = literalPrefix(item.internalPrefix === undefined ? "/" : item.internalPrefix);
      const id = `${url.origin}\0${external}`;
      if (seen.has(id)) throw new Error();
      seen.add(id);
      return { origin: url.origin, external, internal, service: item.service };
    } catch {
      // Do not include user-entered URLs (which could contain credentials).
      throw new ConfigLookupError(`Invalid or duplicate apiGatewayRoutes rule ${index + 1}. Set an HTTP(S) origin, unique externalPrefix, service, and optional internalPrefix.`);
    }
  });
  return rules.sort((a, b) => b.external.length - a.external.length);
}

function rewriteGateway(route, service, http, rules) {
  const candidates = rules.filter((rule) => rule.origin === http.origin);
  if (candidates.length === 0) {
    const host = http.hostname?.replace(/^\[|\]$/g, "");
    const loopback = http.protocol === "http:" && LOOPBACK_HOSTS.has(host);
    const target = !http.origin ? { kind: "service", name: service } : loopback ?
      { kind: "loopback", host, port: Number(http.port || "80") } : { kind: "unverified" };
    return { ...route, target, origin: http.origin };
  }
  const rule = candidates.find(({ external }) => route.path === external || route.path.startsWith(`${external}/`));
  if (!rule) throw new ConfigLookupError("The Feign URL uses a configured gateway, but no apiGatewayRoutes prefix matches its path.");
  const remainder = route.path.slice(rule.external.length);
  return { ...composePath(rule.internal, remainder), publicPath: route.path,
    target: { kind: "gateway", name: rule.service }, origin: http.origin };
}

function targetContext(values) {
  const paths = new Set(CONTEXT_KEYS.map((key) => values.get(key)?.trim() || "/").map(literalPrefix).filter(Boolean));
  if (paths.size > 1) throw new ConfigLookupError("The servlet context path and WebFlux base path disagree in local config.");
  return paths.values().next().value ?? "";
}

function routeVariants(method, load, rules = []) {
  const templates = [method.url, method.base, method.route, method.service].map(compileTemplate);
  const result = new Map();
  for (const { values, files } of bindings(templates, load, method.kind === "controller" ? CONTEXT_KEYS : [])) {
    const [url, base, relative, service] = templates.map((parts) => render(parts, values));
    if (method.kind === "feign" && !SERVICE_NAME.test(service)) {
      throw new ConfigLookupError("The Feign client needs a literal local service name.");
    }
    const http = httpBase(url);
    const prefix = method.kind === "controller" ? targetContext(values) : http.pathname;
    const route = rewriteGateway(composePath(prefix, base, relative), service, http, rules);
    const id = JSON.stringify([route.shape, route.target, route.origin, route.publicPath]);
    if (!result.has(id)) result.set(id, { ...route, files: new Set() });
    for (const file of files) result.get(id).files.add(file);
    if (route.target.kind === "gateway") result.get(id).files.add(".zed/settings.json (apiGatewayRoutes)");
  }
  return result;
}

export function resolveFeignRoutes(uri, method, worktree, repo, searchPaths, gatewayConfig) {
  const rules = gatewayRules(gatewayConfig);
  return routeVariants(method, (keys) => createRouteConfigReader(worktree, repo, searchPaths)(uri).declarations(keys), rules);
}

function localHttpEndpoint(config) {
  if (!config) return;
  try {
    const docs = config.declarations(LOCAL_ENDPOINT_KEYS);
    const entries = (key) => new Set(docs.flatMap(({ values }) => values.has(key) ? [values.get(key).trim()] : []));
    const ports = entries("server.port");
    const [rawPort] = ports;
    if (ports.size !== 1 || !/^[1-9]\d{0,4}$/.test(rawPort) || Number(rawPort) > 65535 ||
        !docs.some(({ file, values }) => file.startsWith("./") && values.has("server.port"))) return;
    const addresses = entries("server.address");
    if (addresses.size > 1) return;
    const ssl = entries("server.ssl.enabled");
    const configuredTls = ["server.ssl.bundle", "server.ssl.key-store", "server.ssl.certificate",
      "server.ssl.certificate-private-key"].some((key) => entries(key).size > 0);
    if (ssl.size > 1 || (ssl.size === 1 ? !ssl.has("false") : configuredTls)) return;
    return { port: Number(rawPort), address: [...addresses][0], files: docs.map(({ file }) => file) };
  } catch (error) {
    if (!(error instanceof ConfigLookupError)) throw error;
  }
}

function targetMatch(target, service, endpoint) {
  if (target.kind === "gateway") return service === target.name ? "confirmed" : "excluded";
  if (target.kind === "service") return service === target.name ? "confirmed" : "possible";
  if (target.kind !== "loopback" || !endpoint) return "possible";
  if (endpoint.port !== target.port) return "excluded";
  const address = endpoint.address;
  if (!address || address === target.host) return "confirmed";
  if (address === "0.0.0.0") return target.host === "::1" ? "excluded" : "confirmed";
  if (address === "::") return target.host === "::1" ? "confirmed" : "possible";
  if (LOOPBACK_HOSTS.has(address)) return "possible";
  return "excluded";
}

function symbolRouteHints(name, verb, variants, live) {
  // A simple pinned Spring label can eliminate impossible candidates before
  // file reads. Keep dynamic/unknown labels and live sources conservatively.
  // The controller index omits the servlet/WebFlux prefix, so compare a suffix.
  if (live) return variants;
  const match = /^@(\/[^ ]*) -- (GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.exec(name);
  if (!match) return variants;
  if (match[2] !== verb) return [];
  try {
    const suffix = composePath(match[1]).shape.replace(/\/$/, "");
    return variants.filter((route) => route.shape.replace(/\/$/, "").endsWith(suffix));
  } catch (error) {
    if (!(error instanceof ConfigLookupError)) throw error;
    return variants;
  }
}

function locationId({ uri, range }) {
  return `${uri}:${range.start.line}:${range.start.character}`;
}

export function findApiImplementations(symbols, search, { worktree, repo, searchPaths, verb, sourceAt }) {
  if (!Array.isArray(symbols)) throw new ConfigLookupError("The Spring endpoint index could not be read. Use Project Symbols to search manually.");
  const root = fs.realpathSync(worktree);
  const sources = new Map();
  const examined = new Set();
  const hits = new Map();
  const serviceAt = createRouteConfigReader(worktree, repo, searchPaths);
  const endpoints = new WeakMap();
  const variants = [...search.values()];
  const needsEndpoint = variants.some(({ target }) => target.kind === "loopback");
  const blocked = new Set();
  let sourceUnits = 0;
  for (const symbol of symbols) {
    if (typeof symbol?.name !== "string" || !symbol.name.startsWith("@/")) continue;
    const location = symbol.location;
    const { uri, range } = location ?? {};
    if (typeof uri !== "string" || !range?.start) continue;
    const live = sourceAt(uri);
    const hinted = symbolRouteHints(symbol.name, verb, variants, live);
    if (hinted.length === 0) continue;
    const key = locationId(location);
    if (examined.has(key)) continue;
    let config;
    try {
      config = serviceAt(uri);
    } catch (error) {
      if (!(error instanceof ConfigLookupError)) throw error;
      // An unidentifiable module cannot establish a confirmed target. Do not
      // let unrelated config errors invalidate a different, proven service.
      continue;
    }
    if (needsEndpoint && !endpoints.has(config)) endpoints.set(config, localHttpEndpoint(config));
    const endpoint = endpoints.get(config);
    const service = config.name;
    const eligible = variants.filter(({ target }) => targetMatch(target, service, endpoint) !== "excluded");
    if (!hinted.some((route) => eligible.includes(route))) continue;
    examined.add(key);
    if (examined.size > MAX_SYMBOLS) throw new ConfigLookupError("Too many candidate Spring symbols. Use Project Symbols to narrow the search.");
    if (!sources.has(uri)) {
      const saved = readWorktreeJava(root, uri);
      if (!saved) continue;
      if (sources.size >= MAX_SOURCES) throw new ConfigLookupError("Too many candidate source files for route lookup. Use Project Symbols to narrow the search.");
      const source = { relativePath: saved.relativePath, source: live ?? { text: saved.text } };
      sources.set(uri, source);
      sourceUnits += source.source.text.length;
      if (sourceUnits > MAX_SOURCE_UNITS) throw new ConfigLookupError("The Spring mapping sources exceed the route lookup limit.");
    }
    const candidate = sources.get(uri);
    // The index also contains Feign declarations. Require an actual controller
    // at the indexed annotation, not just a matching symbol label.
    const controller = controllerMethodAtSymbol(candidate.source, range.start);
    if (!controller || controller.verb !== verb) continue;
    let routes;
    try {
      routes = routeVariants(controller, config.declarations);
    } catch (error) {
      if (!(error instanceof ConfigLookupError)) throw error;
      for (const route of hinted) {
        if (targetMatch(route.target, service, endpoint) === "confirmed") blocked.add(route);
      }
      continue;
    }
    for (const route of routes.values()) {
      if (!eligible.some((from) => from.shape === route.shape)) continue;
      const destination = { uri, range: controller.range, relativePath: candidate.relativePath,
        label: `${controller.name}.${controller.method}`, service };
      const candidates = hits.get(route.shape) ?? new Map();
      candidates.set(locationId(destination), { destination, files: route.files, endpoint });
      hits.set(route.shape, candidates);
      if (candidates.size > MAX_TARGETS) throw new ConfigLookupError("Too many matching controller methods. Use Project Symbols to narrow the search.");
    }
  }
  const targets = new Map();
  let incomplete = blocked.size > 0;
  for (const from of variants) {
    const candidates = [...(hits.get(from.shape)?.values() ?? [])];
    const classify = ({ destination, endpoint }) => targetMatch(from.target, destination.service, endpoint);
    const confirmed = candidates.filter((candidate) => classify(candidate) === "confirmed");
    if (confirmed.length === 0) incomplete = true;
    // Explicit gateway targets and contradictory endpoint evidence exclude
    // unrelated services even from the manual route picker.
    for (const { destination, files, endpoint } of confirmed.length ? confirmed : candidates.filter((candidate) => classify(candidate) === "possible")) {
      const id = locationId(destination);
      const target = targets.get(id) ?? { ...destination, routes: new Map(), files: new Set() };
      const path = from.publicPath === undefined ? from.path : `${from.publicPath} → ${from.path}`;
      target.routes.set(path, path);
      for (const file of [...from.files, ...files]) target.files.add(file);
      if (from.target.kind === "loopback" && endpoint && targetMatch(from.target, destination.service, endpoint) === "confirmed") {
        for (const file of endpoint.files) target.files.add(file);
      }
      targets.set(id, target);
      if (targets.size > MAX_TARGETS) throw new ConfigLookupError("Too many matching controller methods. Use Project Symbols to narrow the search.");
    }
  }
  return { targets: [...targets.values()], incomplete };
}
