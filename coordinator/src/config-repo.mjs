import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const EXTENSIONS = ["properties", "yml", "yaml"];
const CONFIG_NAME = /^[a-zA-Z0-9_+@][a-zA-Z0-9._+@-]{0,127}$/;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_YAML_DEPTH = 64;
const MAX_PROFILE_CHOICES = 48;
const MAX_ACTIVE_PROFILES = 16;
const MAX_SEARCH_PATHS = 8;
const MAX_CONFIG_FILES = 128;
const MAX_CONFIG_DIRECTORIES = 48;
const MAX_PROFILE_SCAN_ENTRIES = 8192;
const MAX_LOOKUP_BYTES = 8 * 1024 * 1024;
const MAX_IMPORT_DEPTH = 16;
const BOOT_PROFILE_KEY = "spring.profiles.active";
const BOOT_NAME_KEY = "spring.application.name";
const decoder = new TextDecoder("utf-8", { fatal: true });

export class ConfigLookupError extends Error {}

export function isConfigSource(uri) {
  try {
    const url = new URL(uri);
    return url.protocol === "file:" && !url.search && !url.hash && fileURLToPath(url).endsWith(".java");
  } catch {
    return false;
  }
}

export function updateConfigSourceText(previous, version, changes) {
  if (!Number.isSafeInteger(version) || (previous !== undefined && version <= previous.version) ||
      !Array.isArray(changes) || changes.length === 0) return;
  let text = previous?.text;
  for (const change of changes) {
    if (typeof change?.text !== "string" || change.text.length > MAX_FILE_BYTES) return;
    if (change.range === undefined) {
      text = change.text;
    } else {
      if (text === undefined) return;
      const start = offsetOf(text, change.range?.start);
      const end = offsetOf(text, change.range?.end);
      if (start === undefined || end === undefined || end < start) return;
      text = text.slice(0, start) + change.text + text.slice(end);
    }
    if (text.length > MAX_FILE_BYTES) return;
  }
  return { version, text };
}

export function offsetOf(text, position) {
  const { line, character } = position ?? {};
  if (!Number.isSafeInteger(line) || line < 0 || !Number.isSafeInteger(character) || character < 0) return;
  let start = 0;
  const breaks = /\r\n|\n|\r/g;
  for (let index = 0; index < line; index++) {
    const match = breaks.exec(text);
    if (match === null) return;
    start = breaks.lastIndex;
  }
  const end = breaks.exec(text)?.index ?? text.length;
  if (start + character <= end) return start + character;
}

function validatedConfigRepo(root, configuredPath) {
  if (typeof configuredPath !== "string" || configuredPath.trim().length === 0) {
    throw new ConfigLookupError("Set zed-spring-tools.configRepo in the Spring Tools LSP settings (.zed/settings.json).");
  }
  if (path.isAbsolute(configuredPath) || path.win32.isAbsolute(configuredPath) ||
      /^[a-z]:/i.test(configuredPath) || /\p{Cc}/u.test(configuredPath)) {
    throw new ConfigLookupError("configRepo must be a relative directory inside the worktree.");
  }
  const repo = path.resolve(root, configuredPath);
  if (repo === root || !inside(root, repo) || !safeStat(root, repo)?.isDirectory()) {
    throw new ConfigLookupError("configRepo must be an existing subdirectory of the worktree and cannot use symlinks.");
  }
  return repo;
}

function worktreeServiceSource(root, worktree, repo, uri) {
  if (!isConfigSource(uri)) throw new ConfigLookupError("Use this action on a config reference in a Java annotation.");
  const sourcePath = fileURLToPath(uri);
  const source = inside(root, sourcePath) ? sourcePath : path.resolve(root, path.relative(worktree, sourcePath));
  if (!inside(root, source) || (repo !== undefined && inside(repo, source)) || !safeStat(root, path.dirname(source))?.isDirectory()) {
    throw new ConfigLookupError("The Java file must be in a service inside this worktree, outside the config repo.");
  }
  return source;
}

export function resolveConfigLookup(worktree, configuredPath, uri, configSearchPaths) {
  const root = fs.realpathSync(worktree);
  const repo = validatedConfigRepo(root, configuredPath);
  const service = findServiceConfig(root, worktreeServiceSource(root, worktree, repo, uri));
  const lookup = serviceLookup(root, repo, service, configReader(root), configSearchPaths);
  if (lookup.name === undefined) {
    throw new ConfigLookupError("Set one literal spring.application.name in the service's base application config.");
  }
  return lookup;
}

function serviceLookup(root, repo, { serviceRoot, serviceFiles }, read, configSearchPaths) {
  const declarations = [];
  const visit = configVisitor(read, serviceRoot, [], (entry) => { declarations.push(entry); });
  for (const file of serviceFiles) visit(file);
  const names = baseSettings(declarations, BOOT_NAME_KEY);
  const name = names.length === 1 && CONFIG_NAME.test(names[0]) ? names[0] : undefined;
  const lookup = { root, repo: name === undefined ? undefined : repo, name, serviceRoot, serviceFiles,
    searchPaths: repo === undefined ? [] : normalizeSearchPaths(configSearchPaths), ...settingsForProfiles(declarations) };
  lookup.profiles = expandConfigProfiles(lookup, lookup.configuredProfiles ?? []);
  return lookup;
}

// One bounded snapshot per lookup. Share parsed files and module metadata
// across indexed methods rather than re-reading application config for each.
export function createRouteConfigReader(worktree, configuredPath, configSearchPaths) {
  const root = fs.realpathSync(worktree);
  const repo = configuredPath === undefined ? undefined : validatedConfigRepo(root, configuredPath);
  const read = configReader(root);
  const sources = new Map();
  const modules = new Map();
  let reads = 0;
  return (uri) => {
    if (!sources.has(uri)) {
      const file = worktreeServiceSource(root, worktree, repo, uri);
      const service = findServiceConfig(root, file, { optional: true });
      if (service && !modules.has(service.serviceRoot)) {
        try {
          const lookup = serviceLookup(root, repo, service, read, configSearchPaths);
          const values = new Map();
          modules.set(service.serviceRoot, { name: lookup.name, declarations: (keys) => {
            const key = JSON.stringify([...keys].sort());
            if (!values.has(key)) {
              if (++reads > MAX_CONFIG_FILES) throw new ConfigLookupError("Too many local config reads for route matching.");
              values.set(key, readRouteConfig(lookup, keys, read));
            }
            return values.get(key);
          } });
        } catch (error) {
          if (!(error instanceof ConfigLookupError)) throw error;
          modules.set(service.serviceRoot, { error });
        }
      }
      sources.set(uri, service && modules.get(service.serviceRoot));
    }
    const result = sources.get(uri);
    if (result?.error) throw result.error;
    return result ?? { declarations: () => [] };
  };
}

function normalizeSearchPaths(paths = ["{application}"]) {
  if (!Array.isArray(paths) || paths.length > MAX_SEARCH_PATHS) {
    throw new ConfigLookupError(`configSearchPaths must be an array of at most ${MAX_SEARCH_PATHS} relative paths.`);
  }
  return [...new Set(paths)].map((value) => {
    const segments = typeof value === "string" ? value.split("/") : [];
    if (segments.length === 0 || segments.length > 8 ||
        segments.some((part) => !CONFIG_NAME.test(part) && part !== "{application}" && part !== "{profile}") ||
        segments.filter((part) => part === "{profile}").length > 1) {
      throw new ConfigLookupError("configSearchPaths accepts relative directory segments and the {application} and {profile} placeholders only.");
    }
    return segments;
  });
}

function configDirectories(lookup, profiles) {
  const { root, repo, name, searchPaths } = lookup;
  if (!safeStat(root, repo)?.isDirectory()) throw new ConfigLookupError("The config repo is no longer available.");
  const result = new Map();
  for (const segments of searchPaths) {
    const perProfile = segments.includes("{profile}");
    for (const profile of perProfile ? profiles : [undefined]) {
      const directory = path.join(repo, ...segments.map((part) =>
        part === "{application}" ? name : part === "{profile}" ? profile : part));
      const stat = safeStat(root, directory);
      if (stat === undefined) continue;
      if (!stat.isDirectory()) throw new ConfigLookupError("A config search path is not a directory.");
      // Keep profiles from every template that resolved to the same directory.
      const selected = new Set([...(result.get(directory) ?? []), ...(perProfile ? [profile] : profiles)]);
      result.set(directory, [...selected]);
      if (result.size >= MAX_CONFIG_DIRECTORIES) throw new ConfigLookupError("Too many matching config directories; narrow configSearchPaths.");
    }
  }
  result.set(repo, profiles);
  return result;
}

export function listConfigProfiles(lookup) {
  const { root, repo, name, searchPaths } = lookup;
  const found = new Set();
  let scanned = 0;
  const trackEntry = () => {
    if (++scanned > MAX_PROFILE_SCAN_ENTRIES) throw new ConfigLookupError("Too many entries to discover profiles; set spring.profiles.active or narrow configSearchPaths.");
  };
  const add = (profile) => {
    found.add(profile);
    if (found.size > MAX_PROFILE_CHOICES) {
      throw new ConfigLookupError("Too many profile choices; set spring.profiles.active or narrow configSearchPaths.");
    }
  };
  for (const directory of configDirectories(lookup, []).keys()) {
    const dir = fs.opendirSync(directory);
    try {
      for (let entry; (entry = dir.readSync()) !== null;) {
        trackEntry();
        if (!entry.isFile()) continue;
        const extension = path.extname(entry.name);
        if (!EXTENSIONS.includes(extension.slice(1))) continue;
        const stem = entry.name.slice(0, -extension.length);
        const prefix = [`${name}-`, "application-"].find((value) => stem.startsWith(value));
        const profile = prefix === undefined ? "" : stem.slice(prefix.length);
        if (CONFIG_NAME.test(profile)) add(profile);
      }
    } finally {
      dir.closeSync();
    }
  }
  for (const segments of searchPaths) {
    const index = segments.indexOf("{profile}");
    if (index < 0) continue;
    const substitute = (part) => part === "{application}" ? name : part;
    const prefix = path.join(repo, ...segments.slice(0, index).map(substitute));
    if (!safeStat(root, prefix)?.isDirectory()) continue;
    const dir = fs.opendirSync(prefix);
    try {
      for (let entry; (entry = dir.readSync()) !== null;) {
        trackEntry();
        if (!entry.isDirectory() || !CONFIG_NAME.test(entry.name)) continue;
        const selected = path.join(prefix, entry.name, ...segments.slice(index + 1).map(substitute));
        if (safeStat(root, selected)?.isDirectory()) add(entry.name);
      }
    } finally {
      dir.closeSync();
    }
  }
  return [...found].sort();
}

export function expandConfigProfiles(lookup, chosen) {
  const profiles = new Set();
  for (const name of [...lookup.includedProfiles, ...chosen]) {
    const queue = [name];
    for (let i = 0; i < queue.length; i++) {
      const profile = queue[i];
      if (profiles.has(profile)) continue;
      if (!CONFIG_NAME.test(profile) || profiles.size >= MAX_ACTIVE_PROFILES) {
        throw new ConfigLookupError(`Use at most ${MAX_ACTIVE_PROFILES} literal profiles for local config lookup.`);
      }
      profiles.add(profile);
      for (const member of lookup.profileGroups.get(profile) ?? []) {
        if (queue.length >= MAX_ACTIVE_PROFILES * MAX_ACTIVE_PROFILES) {
          throw new ConfigLookupError("Too many members in the configured profile groups.");
        }
        queue.push(member);
      }
    }
  }
  return [...profiles];
}

export function findConfigDeclarations(lookup, profiles, query, maxResults = Infinity) {
  const { root, repo } = lookup;
  const keys = new Set(typeof query === "string" ? [query] : query.keys);
  const prefix = typeof query === "string" ? undefined : query.prefix;
  const targets = new Map();
  const find = (entry, file) => {
    if (!keys.has(entry.key) && (prefix === undefined ||
        (!entry.key.startsWith(`${prefix}.`) && !entry.key.startsWith(`${prefix}[`)))) return;
    const relativePath = inside(repo, file) ? posixRelative(repo, file) : `./${posixRelative(root, file)}`;
    const start = { line: entry.line, character: entry.column };
    const uri = pathToFileURL(file).href;
    targets.set(`${uri}:${entry.line}:${entry.column}`, { relativePath, uri, range: { start, end: start } });
    return targets.size > maxResults;
  };
  visitLookupFiles(lookup, profiles, find);
  return [...targets.values()];
}

// Used only for explicitly requested route keys; never returns an entire config
// file to a protocol peer. Keep documents separate so route variants do not
// mix conflicting keys from unrelated activation documents.
function readRouteConfig(lookup, keys, read) {
  const documents = new Map();
  let count = 0;
  visitLookupFiles(lookup, lookup.profiles, (entry, file) => {
    if (!keys.has(entry.key)) return;
    if (++count > 256) throw new ConfigLookupError("Too many local declarations for the route keys.");
    const id = `${file}:${entry.document}`;
    let doc = documents.get(id);
    if (!doc) {
      const relative = lookup.repo && inside(lookup.repo, file)
        ? posixRelative(lookup.repo, file) : `./${posixRelative(lookup.root, file)}`;
      doc = { file: relative, values: new Map() };
      documents.set(id, doc);
    }
    const previous = doc.values.get(entry.key);
    if (typeof entry.value !== "string" || (previous !== undefined && previous !== entry.value)) {
      throw new ConfigLookupError(`A config document has ambiguous declarations for ${entry.key}.`);
    }
    doc.values.set(entry.key, entry.value);
  }, true, read);
  return [...documents.values()];
}

function visitLookupFiles(lookup, profiles, find, includeServiceFiles = false, read = configReader(lookup.root)) {
  const { repo, name, serviceRoot, serviceFiles } = lookup;
  validateProfiles(profiles);
  for (const [directory, directoryProfiles] of repo === undefined ? [] : configDirectories(lookup, profiles)) {
    const stems = new Set([...directoryProfiles.flatMap((profile) => [`${name}-${profile}`, `application-${profile}`]), name, "application"]);
    const visit = configVisitor(read, repo, profiles, find, directoryProfiles);
    for (const stem of stems) {
      for (const extension of EXTENSIONS) {
        if (visit(path.join(directory, `${stem}.${extension}`))) return;
      }
    }
  }
  // Config declaration navigation only includes explicit service imports.
  // Route matching also needs local service files, without assigning priority.
  const visitService = configVisitor(read, serviceRoot, profiles, (entry, file, imported) =>
    (includeServiceFiles || imported) && find(entry, file));
  for (const file of serviceFiles) {
    if (visitService(file)) return;
  }
  for (const directory of new Set(serviceFiles.map((file) => path.dirname(file)))) {
    for (const profile of profiles) {
      for (const extension of EXTENSIONS) {
        if (visitService(path.join(directory, `application-${profile}.${extension}`))) return;
      }
    }
  }
}

function validateProfiles(profiles) {
  if (!Array.isArray(profiles) || profiles.length > MAX_ACTIVE_PROFILES || profiles.some((name) => !CONFIG_NAME.test(name))) {
    throw new ConfigLookupError(`Use at most ${MAX_ACTIVE_PROFILES} literal profiles for local config lookup.`);
  }
}

function findServiceConfig(root, source, { optional = false } = {}) {
  for (let dir = path.dirname(source); inside(root, dir); dir = path.dirname(dir)) {
    const dirs = [path.join(dir, "src", "main", "resources"), dir];
    const found = [];
    for (const directory of dirs) {
      for (const extension of EXTENSIONS) {
        const file = path.join(directory, `application.${extension}`);
        if (safeStat(root, file) !== undefined) found.push(file);
      }
    }
    if (found.length > 0) return { serviceRoot: dir, serviceFiles: found };
    // Do not inherit a different module's service name from above a build root.
    if (dir === root || ["pom.xml", "build.gradle", "build.gradle.kts"].some((name) =>
      safeStat(root, path.join(dir, name))?.isFile())) break;
  }
  if (!optional) throw new ConfigLookupError("No base application.properties, application.yml or application.yaml was found for this service.");
}

function baseSettings(entries, key) {
  return [...new Set(entries.filter((entry) => entry.base && entry.key === key).map((entry) => entry.value))];
}

function settingValues(entries, key) {
  const plain = baseSettings(entries, key);
  const indexed = new Map();
  for (const entry of entries) {
    if (!entry.base || !entry.key.startsWith(`${key}[`)) continue;
    const index = /^\[(\d+)\]$/.exec(entry.key.slice(key.length))?.[1];
    if (index === undefined) continue;
    if (indexed.has(index) && indexed.get(index) !== entry.value) return undefined;
    indexed.set(index, entry.value);
  }
  if (plain.length > 1 || (plain.length && indexed.size)) return undefined;
  const values = plain.length ? plain : [...indexed].sort(([a], [b]) => Number(a) - Number(b)).map(([, value]) => value);
  const parts = values.flatMap((value) => typeof value === "string" ? value.split(",").map((part) => part.trim()) : [null]);
  return parts.every((name) => CONFIG_NAME.test(name ?? "")) ? [...new Set(parts)] : undefined;
}

function settingsForProfiles(entries) {
  const groupNames = new Set(entries.filter(({ base }) => base).flatMap(({ key }) => {
    const prefix = "spring.profiles.group.";
    if (!key.startsWith(prefix)) return [];
    const name = key.slice(prefix.length).split("[", 1)[0];
    return CONFIG_NAME.test(name) ? [name] : [];
  }));
  const hasActive = entries.some(({ key, base }) => base && (key === BOOT_PROFILE_KEY || key.startsWith(`${BOOT_PROFILE_KEY}[`)));
  return {
    configuredProfiles: hasActive ? settingValues(entries, BOOT_PROFILE_KEY) : settingValues(entries, "spring.profiles.default"),
    includedProfiles: settingValues(entries, "spring.profiles.include") ?? [],
    profileGroups: new Map([...groupNames].map((name) => [name, settingValues(entries, `spring.profiles.group.${name}`) ?? []])),
  };
}

function posixRelative(root, file) {
  return path.relative(root, file).split(path.sep).join("/");
}

function configReader(root) {
  const cache = new Map();
  let bytesRead = 0;
  return (file) => {
    if (cache.has(file)) return cache.get(file);
    const stat = safeStat(root, file);
    if (stat === undefined) return;
    bytesRead += stat.size;
    if (cache.size >= MAX_CONFIG_FILES || bytesRead > MAX_LOOKUP_BYTES) {
      throw new ConfigLookupError("This config lookup exceeds the file or byte limit; narrow the search paths or imports.");
    }
    const entries = readConfig(root, file, stat);
    cache.set(file, entries);
    return entries;
  };
}

function configVisitor(read, boundary, profiles, onEntry, variantProfiles = profiles) {
  const visited = new Map();
  const active = new Set(profiles);
  const visit = (file, imported = false, depth = 0, optional = true) => {
    if (depth > MAX_IMPORT_DEPTH) throw new ConfigLookupError("Local config imports are nested too deeply.");
    // Permit a target seen directly to be offered as an explicit import later,
    // but never chase the same import edge repeatedly or loop on a cycle.
    if (visited.has(file) && (!imported || visited.get(file))) return false;
    const entries = read(file);
    if (entries === undefined) {
      if (!optional) throw new ConfigLookupError("A required relative spring.config.import file was not found.");
      return false;
    }
    visited.set(file, imported);
    for (const entry of entries) {
      if (!entry.base && !declarationApplies(entry, active)) continue;
      if (onEntry(entry, file, imported)) return true;
      if (entry.key !== "spring.config.import" && !/^spring\.config\.import\[\d+\]$/.test(entry.key)) continue;
      for (const spec of entry.value?.split(",") ?? []) {
        let target = spec.trim();
        const isOptional = target.startsWith("optional:");
        if (isOptional) target = target.slice("optional:".length);
        // Do not resolve URI schemes/absolute paths, wildcard imports,
        // placeholders, or runtime-specific location attributes.
        if (!target || /[:*?\[\]{}\\\p{Cc}]/u.test(target) || path.isAbsolute(target) || path.win32.isAbsolute(target) ||
            !EXTENSIONS.includes(path.extname(target).slice(1))) continue;
        const importedFile = path.resolve(path.dirname(file), target);
        const relative = posixRelative(boundary, importedFile);
        if (!inside(boundary, importedFile) || relative.split("/").some((part) => part.startsWith("."))) {
          throw new ConfigLookupError("A relative config import escapes its service or config repo, or targets a hidden directory.");
        }
        if (visit(importedFile, true, depth + 1, isOptional)) return true;
        const extension = path.extname(importedFile);
        const base = importedFile.slice(0, -extension.length);
        for (const profile of variantProfiles) {
          if (visit(`${base}-${profile}${extension}`, true, depth + 1)) return true;
        }
      }
    }
    return false;
  };
  return visit;
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function safeStat(root, file) {
  if (!inside(root, file)) throw new ConfigLookupError("Refusing a path outside the worktree.");
  let candidate = root;
  let stat;
  const parts = path.relative(root, file).split(path.sep).filter(Boolean);
  for (const [index, part] of parts.entries()) {
    candidate = path.join(candidate, part);
    stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (stat === undefined) return undefined;
    if (stat.isSymbolicLink() || (index < parts.length - 1 && !stat.isDirectory())) {
      throw new ConfigLookupError("Config lookup cannot follow symlinks or traverse non-directory paths.");
    }
  }
  return stat ?? fs.lstatSync(root);
}

function readConfig(root, file, stat) {
  const label = path.relative(root, file);
  if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {
    throw new ConfigLookupError(`Cannot read ${label}: expected a regular config file no larger than 512 KiB.`);
  }
  try {
    return parseConfig(readStableText(file, stat), path.extname(file).slice(1));
  } catch (error) {
    // Parser and OS messages may include the contents of a private config.
    const detail = error instanceof ConfigLookupError ? ` (${error.message})` : "";
    throw new ConfigLookupError(`Cannot read ${label}${detail}.`);
  }
}

function readStableText(file, stat) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const current = fs.fstatSync(fd);
    if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino || current.size > MAX_FILE_BYTES) {
      throw new Error("file changed");
    }
    const buffer = Buffer.alloc(current.size + 1);
    let size = 0;
    for (let count; size < buffer.length && (count = fs.readSync(fd, buffer, size, buffer.length - size, null)) > 0;) {
      size += count;
    }
    if (size !== current.size) throw new Error("file changed");
    return decoder.decode(buffer.subarray(0, size));
  } finally {
    fs.closeSync(fd);
  }
}

export function readWorktreeJava(root, uri) {
  if (!isConfigSource(uri)) return;
  try {
    const file = fileURLToPath(uri);
    const relativePath = posixRelative(root, file);
    if (!inside(root, file) || /\p{Cc}/u.test(relativePath) || relativePath.split("/").some((part) => part.startsWith("."))) return;
    const stat = safeStat(root, file);
    if (!stat?.isFile() || stat.size > MAX_FILE_BYTES) return;
    return { relativePath, text: readStableText(file, stat) };
  } catch {
    return undefined;
  }
}

export function parseConfig(text, extension) {
  const lines = text.split(/\r\n|\n|\r/);
  const documents = extension === "properties" ? propertiesDocuments(lines) : yamlDocuments(lines);
  return documents.flatMap((document, index) => {
    const entries = document.filter((entry) => !entry.mapping);
    const selectors = entries.filter(({ key }) => /^(?:spring\.config\.activate\.on-profile|spring\.profiles)(?:\[\d+\])?$/.test(key));
    const conditional = entries.some(({ key }) => /^spring\.config\.activate\.on-cloud-platform(?:\[\d+\])?$/.test(key));
    const base = selectors.length === 0 && !conditional;
    const expression = !conditional && selectors.length > 0 && selectors.every(({ value }) => typeof value === "string")
      ? selectors.map(({ value }) => `(${value})`).join("|") : undefined;
    return entries.map(({ mapping: _mapping, ...entry }) => ({ ...entry, base, expression, document: index }));
  });
}

function declarationApplies(entry, active) {
  if (active.size === 0 || typeof entry.expression !== "string" || entry.expression.length > 256) return false;
  // Matches Spring profile names and the !, &, | and parenthesis operators.
  // Comma-separated selectors are alternatives. Mixing & and | requires
  // parentheses, as in Spring's profile expressions.
  const tokens = entry.expression.match(/[^\s!&|(),]+|[!&|(),]/g) ?? [];
  let next = 0;
  const term = () => {
    const token = tokens[next++];
    if (token === "!") return !term();
    if (token === "(") {
      const value = group();
      if (tokens[next++] !== ")") throw new Error();
      return value;
    }
    if (!CONFIG_NAME.test(token ?? "")) throw new Error();
    return active.has(token);
  };
  const group = () => {
    let result = term();
    let mode;
    while (["&", "|", ","].includes(tokens[next])) {
      const operator = tokens[next++] === "&" ? "and" : "or";
      if (mode !== undefined && mode !== operator) throw new Error();
      mode = operator;
      const other = term();
      result = mode === "and" ? result && other : result || other;
    }
    return result;
  };
  try {
    const value = group();
    return next === tokens.length && value;
  } catch {
    return false;
  }
}

function propertiesDocuments(lines) {
  const documents = [[]];
  for (let line = 0; line < lines.length; line++) {
    let text = lines[line];
    if (/^[#!]---[\t ]*$/.test(text)) {
      documents.push([]);
      continue;
    }
    const column = text.search(/[^\t \f]/);
    if (column < 0 || /^[#!]/.test(text[column])) continue;
    text = text.slice(column);
    const start = line;
    while (/\\+$/.exec(text)?.[0].length % 2 === 1 && line + 1 < lines.length) {
      text = text.slice(0, -1) + lines[++line].replace(/^[\t \f]+/, "");
    }
    let separator = 0;
    for (; separator < text.length; separator++) {
      if (text[separator] === "\\") separator++;
      else if (/[\t \f=:]/.test(text[separator])) break;
    }
    if (separator === 0 || separator > text.length) {
      throw new ConfigLookupError(`invalid Properties syntax at line ${start + 1}`);
    }
    const key = text.slice(0, separator);
    const value = text.slice(separator).replace(/^[\t \f]*[=:]?[\t \f]*/, "");
    const unescape = (value) => value.replace(/\\(u([0-9a-fA-F]{4})|u|.)/g, (_, escape, hex) => {
      if (escape === "u") throw new ConfigLookupError(`invalid Properties escape at line ${start + 1}`);
      if (hex !== undefined) return String.fromCharCode(Number.parseInt(hex, 16));
      return ({ t: "\t", r: "\r", n: "\n", f: "\f" })[escape] ?? escape;
    });
    documents.at(-1).push({ key: unescape(key), value: unescape(value), line: start, column });
  }
  return documents;
}

function yamlDocuments(lines) {
  const documents = [[]];
  const stack = [];
  let blockIndent;
  let rootIndent;
  for (let line = 0; line < lines.length; line++) {
    const raw = lines[line];
    let column = raw.search(/[^ ]/);
    if (column < 0 || (blockIndent !== undefined && column > blockIndent) || raw[column] === "#") continue;
    if (raw[column] === "\t") throw new ConfigLookupError(`invalid YAML indentation at line ${line + 1}`);
    blockIndent = undefined;
    if (column === 0 && /^(?:---|\.\.\.)(?:[\t ]+#.*|[\t ]*)$/.test(raw)) {
      if (documents.at(-1).length > 0) documents.push([]);
      stack.length = 0;
      rootIndent = undefined;
      continue;
    }
    const record = (key, value, at) => {
      const entry = { key, value, line, column: at };
      documents.at(-1).push(entry);
      return entry;
    };
    const frame = (entry, indent, container) => {
      if (stack.length >= MAX_YAML_DEPTH) throw new ConfigLookupError(`YAML nesting exceeds ${MAX_YAML_DEPTH} at line ${line + 1}`);
      stack.push({ entry, indent, container });
    };
    const add = (key, value, at, indent) => {
      if (/^[|>]/.test(value)) {
        if (!/^[|>](?:[+-][1-9]?|[1-9][+-]?)?$/.test(value)) {
          throw new ConfigLookupError(`invalid YAML block scalar at line ${line + 1}`);
        }
        blockIndent = indent;
        frame(record(key, undefined, at), indent, false);
      } else if (value.startsWith("[")) {
        const entry = record(key, undefined, at);
        entry.mapping = true;
        for (const [index, item] of flowSequence(value, line).entries()) record(`${key}[${index}]`, item, at);
        frame(entry, indent, false);
      } else {
        frame(record(key, value === "" ? undefined : yamlScalar(value, line), at), indent, value === "");
      }
    };
    const sequence = /^-(?:[ \t]+|$)/.exec(raw.slice(column));
    // An indentless block list is legal immediately below a mapping key.
    while (stack.length && column <= stack.at(-1).indent) {
      const top = stack.at(-1);
      if (sequence && column === top.indent && top.container && top.sequence !== false && !top.item) break;
      stack.pop();
    }
    let parent = stack.at(-1);
    if (rootIndent === undefined) rootIndent = column;
    if (parent === undefined ? column !== rootIndent || sequence :
        !parent.container || (parent.childIndent !== undefined && column !== parent.childIndent) ||
        (parent.sequence !== undefined && parent.sequence !== Boolean(sequence))) {
      throw new ConfigLookupError(`invalid YAML indentation at line ${line + 1}`);
    }
    if (parent) {
      parent.childIndent = column;
      parent.sequence = Boolean(sequence);
      parent.entry.mapping = true;
    }
    if (sequence) {
      const itemColumn = column;
      column += sequence[0].length;
      const clean = yamlTokens(raw.slice(column), line);
      const item = `${parent.entry.key}[${parent.index ?? 0}]`;
      parent.index = (parent.index ?? 0) + 1;
      if (clean.separator < 0) {
        add(item, clean.text.trim(), itemColumn, itemColumn);
        stack.at(-1).item = true;
        continue;
      }
      const entry = { key: item, mapping: true };
      frame(entry, itemColumn, true);
      parent = stack.at(-1);
      parent.item = true;
      parent.childIndent = column;
      parent.sequence = false;
    }
    const clean = yamlTokens(raw.slice(column), line);
    const keyPart = clean.separator < 0 ? "" : clean.text.slice(0, clean.separator).trimEnd();
    const valuePart = clean.text.slice(clean.separator + 1).trim();
    if (!keyPart || /^[?\-](?:\s|$)|^[:!&*{}\[\],%@`]|^<<$/.test(keyPart)) throw unsupportedYaml(line);
    const segment = yamlScalar(keyPart, line);
    add(parent === undefined ? segment : `${parent.entry.key}.${segment}`, valuePart, column, column);
  }
  return documents;
}

function unsupportedYaml(line) {
  return new ConfigLookupError(`unsupported YAML syntax at line ${line + 1}; use block mappings and scalar lists`);
}

function yamlTokens(text, line) {
  let quote;
  let separator = -1;
  let inFlow = false;
  let start = true;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote !== undefined) {
      if ((quote === '"' && c === "\\") || (quote === "'" && c === "'" && text[i + 1] === "'")) i++;
      else if (c === quote) quote = undefined;
      continue;
    }
    if (c === "#" && (i === 0 || /\s/.test(text[i - 1]))) return { text: text.slice(0, i), separator };
    if (c === " " || c === "\t") continue;
    if (start && (c === "'" || c === '"')) quote = c;
    if (start && /[!&*{}]/.test(c)) throw unsupportedYaml(line);
    if (c === "[" && start) {
      if (inFlow) throw unsupportedYaml(line);
      inFlow = true;
      continue;
    }
    if (inFlow) {
      if (c === "]") inFlow = false;
      start = c === ",";
      continue;
    }
    if (c === ":" && (i + 1 === text.length || /\s/.test(text[i + 1]))) {
      if (separator !== -1) throw new ConfigLookupError(`invalid YAML mapping at line ${line + 1}`);
      separator = i;
      start = true;
    } else start = false;
  }
  if (quote !== undefined || inFlow) throw new ConfigLookupError(`unterminated YAML value at line ${line + 1}`);
  return { text, separator };
}

function flowSequence(text, line) {
  if (!text.endsWith("]")) throw unsupportedYaml(line);
  const items = [];
  let quote;
  let start = 1;
  let startOfItem = true;
  for (let i = 1; i < text.length; i++) {
    const c = text[i];
    if (quote !== undefined) {
      if ((quote === '"' && c === "\\") || (quote === "'" && c === "'" && text[i + 1] === "'")) i++;
      else if (c === quote) quote = undefined;
    } else if ((c === "'" || c === '"') && startOfItem) {
      quote = c;
      startOfItem = false;
    } else if (c === "," || i === text.length - 1) {
      const item = text.slice(start, i).trim();
      if (item !== "") items.push(yamlScalar(item, line));
      else if (c === ",") throw unsupportedYaml(line);
      start = i + 1;
      startOfItem = true;
    } else if (/[{}\[\]]/.test(c)) {
      throw unsupportedYaml(line);
    } else if (c !== " " && c !== "\t") {
      startOfItem = false;
    }
  }
  if (quote !== undefined) throw unsupportedYaml(line);
  return items;
}

function yamlScalar(text, line) {
  try {
    if (text.startsWith('"')) return JSON.parse(text);
    if (text.startsWith("'")) {
      if (!/^'(?:[^']|'')*'$/.test(text)) throw new Error();
      return text.slice(1, -1).replaceAll("''", "'");
    }
    return text;
  } catch {
    throw new ConfigLookupError(`invalid or unsupported YAML quoting at line ${line + 1}`);
  }
}
