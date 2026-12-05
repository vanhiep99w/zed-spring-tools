import { offsetOf } from "./config-repo.mjs";

const annotations = new Map();
const springPackagesByName = new Map();
function register(pkg, names, fields, mode = "placeholder") {
  for (const name of names) {
    annotations.set(`${pkg}.${name}`, { type: `${pkg}.${name}`, fields: new Set(fields), mode });
    springPackagesByName.set(name, [...(springPackagesByName.get(name) ?? []), pkg]);
  }
}
register("org.springframework.beans.factory.annotation", ["Value"], ["value"]);
register("org.springframework.cloud.openfeign", ["FeignClient"], ["value", "name", "url", "path"]);
const web = "org.springframework.web.bind.annotation";
const feignType = "org.springframework.cloud.openfeign.FeignClient";
const controllerTypes = new Set([`${web}.RestController`, "org.springframework.stereotype.Controller"]);
const mappingMethods = new Map(["Get", "Post", "Put", "Patch", "Delete"].map((verb) =>
  [`${web}.${verb}Mapping`, verb.toUpperCase()]));
register(web, ["RequestMapping", "GetMapping", "PostMapping", "PutMapping", "PatchMapping", "DeleteMapping"], ["value", "path"]);
register(web, ["RestController"], [], "marker");
register("org.springframework.stereotype", ["Controller"], [], "marker");
register("org.springframework.scheduling.annotation", ["Scheduled"], [
  "cron", "zone", "fixedDelayString", "fixedRateString", "initialDelayString",
]);
register("org.springframework.kafka.annotation", ["KafkaListener"], ["topics", "groupId"]);
register("org.springframework.amqp.rabbit.annotation", ["RabbitListener"], ["queues"]);
register("org.springframework.jms.annotation", ["JmsListener"], ["destination"]);
register("org.springframework.context.annotation", ["PropertySource"], ["value"]);
register("org.springframework.boot.context.properties", ["ConfigurationProperties"], ["prefix", "value"], "prefix");
register("org.springframework.boot.autoconfigure.condition", ["ConditionalOnProperty"], ["prefix", "name", "value"], "condition");

const identifier = /^[$_\p{L}][$_\p{L}\p{N}\p{M}]*$/u;
const key = /^[\w.\-\[\]]{1,256}$/;
const prefixKey = /^(?=.{1,256}$)[\w-]+(?:\.[\w-]+)*$/;
const indexed = new WeakMap();

// Inspect only direct Java annotation string literals. This lexer intentionally
// does not evaluate expressions or perform project-wide Java type resolution.
function tokenize(text) {
  const tokens = [];
  const stack = [];
  const closing = new Map([["(", ")"], ["{", "}"], ["[", "]"]]);
  const wordOrSpace = /\s+|[$_\p{L}][$_\p{L}\p{N}\p{M}]*/uy;
  const lineEnd = /[\r\n]/g;
  for (let i = 0; i < text.length;) {
    const start = i;
    const first = text[i];
    if (text.startsWith("//", i)) {
      lineEnd.lastIndex = i + 2;
      i = lineEnd.exec(text)?.index ?? text.length;
      continue;
    }
    if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
      continue;
    }
    if (first === '"' || first === "'") {
      const delimiter = text.startsWith('"""', i) ? '"""' : first;
      const end = quotedEnd(text, i, delimiter);
      i = end.next;
      tokens.push({ start, end: i, value: "", string: end.closed && delimiter === '"' });
      continue;
    }
    wordOrSpace.lastIndex = i;
    const word = wordOrSpace.exec(text)?.[0];
    if (word !== undefined && /^\s/.test(word)) {
      i += word.length;
      continue;
    }
    const value = word ?? first;
    i += value.length;
    const index = tokens.length;
    tokens.push({ value, start, end: i });
    if (closing.has(value)) stack.push(index);
    else if (value === ")" || value === "}" || value === "]") {
      const open = stack.pop();
      if (closing.get(tokens[open]?.value) === value) tokens[open].close = index;
    }
  }
  return tokens;
}

function quotedEnd(text, start, delimiter) {
  let i = start + delimiter.length;
  while (i < text.length) {
    if (text.startsWith(delimiter, i)) return { next: i + delimiter.length, closed: true };
    if (delimiter.length === 1 && /[\r\n]/.test(text[i])) break;
    if (text[i++] === "\\" && i < text.length && (delimiter.length > 1 || !/[\r\n]/.test(text[i]))) i++;
  }
  return { next: i, closed: false };
}

function qualifiedName(tokens, start) {
  let name = tokens[start]?.value;
  if (!identifier.test(name ?? "")) return;
  let next = start + 1;
  while (tokens[next]?.value === ".") {
    const part = tokens[next + 1]?.value;
    if (!identifier.test(part ?? "") && part !== "*") return;
    name += `.${part}`;
    next += 2;
  }
  return { name, next };
}

function annotationResolver(tokens) {
  const imports = new Map();
  const packages = new Set();
  const local = new Set();
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].value === "import") {
      const name = qualifiedName(tokens, i + 1);
      if (name === undefined || tokens[name.next]?.value !== ";") continue;
      if (name.name.endsWith(".*")) packages.add(name.name.slice(0, -2));
      else imports.set(name.name.split(".").at(-1), name.name);
    } else if (tokens[i].value === "@" && tokens[i + 1]?.value === "interface") {
      local.add(tokens[i + 2]?.value);
    }
  }
  return (name) => {
    if (name.includes(".")) return annotations.get(name);
    if (local.has(name)) return;
    if (imports.has(name)) return annotations.get(imports.get(name));
    let match;
    for (const pkg of springPackagesByName.get(name) ?? []) {
      if (!packages.has(pkg)) continue;
      if (match !== undefined) return;
      match = annotations.get(`${pkg}.${name}`);
    }
    return match;
  };
}

function stringLiteral(text, token) {
  if (!token?.string) return;
  return { text: text.slice(token.start + 1, token.end - 1), start: token.start + 1, end: token.end - 1 };
}

function stringArguments(text, tokens, start, end) {
  if (start + 1 === end) {
    const literal = stringLiteral(text, tokens[start]);
    return literal === undefined ? [] : [literal];
  }
  if (tokens[start]?.value !== "{" || tokens[start].close !== end - 1) return [];
  const values = [];
  for (let i = start + 1; i < end - 1; i += 2) {
    const literal = stringLiteral(text, tokens[i]);
    if (literal === undefined || (i + 1 < end - 1 && tokens[i + 1].value !== ",")) return [];
    values.push(literal);
  }
  return values;
}

function annotationArguments(text, tokens, open, close) {
  const fields = new Map();
  for (let i = open + 1; i < close;) {
    let end = i;
    while (end < close && tokens[end].value !== ",") end = (tokens[end].close ?? end) + 1;
    const named = identifier.test(tokens[i].value) && tokens[i + 1]?.value === "=";
    const name = named ? tokens[i].value : "value";
    if (fields.has(name)) return;
    fields.set(name, stringArguments(text, tokens, i + (named ? 2 : 0), end));
    i = end + 1;
  }
  return fields;
}

function addPlaceholders(refs, { text, start }, native) {
  if (text.includes("#{")) return;
  for (let i = text.indexOf("${"); i !== -1;) {
    let depth = 1;
    let end = i + 2;
    while (end < text.length && depth !== 0) {
      if (text[end] === "{") depth++;
      else if (text[end] === "}") depth--;
      end++;
    }
    if (depth !== 0) return;
    const content = text.slice(i + 2, end - 1);
    const property = content.split(":", 1)[0];
    if (text[i - 1] !== "\\" && !/[{}\\]/.test(content) && key.test(property)) {
      refs.push({ query: { keys: [property] }, native, start: start + i + 2,
        end: start + i + 2 + property.length, actionStart: start + i, actionEnd: start + end });
    }
    i = text.indexOf("${", end);
  }
}

function addLiteral(refs, literal, query) {
  refs.push({ query, native: true, start: literal.start, end: literal.end,
    actionStart: literal.start, actionEnd: literal.end });
}

function addLiteralReferences(refs, mode, fields) {
  if (mode === "prefix") {
    if (fields.has("prefix") && fields.has("value")) return;
    const values = fields.get("prefix") ?? fields.get("value");
    if (values?.length === 1 && prefixKey.test(values[0].text)) {
      addLiteral(refs, values[0], { prefix: values[0].text });
    }
    return;
  }
  if (fields.has("name") && fields.has("value")) return;
  const names = fields.get("name") ?? fields.get("value");
  const prefixes = fields.get("prefix");
  if (!names?.length || (prefixes !== undefined && prefixes.length !== 1)) return;
  const prefix = prefixes?.[0].text.replace(/\.$/, "") ?? "";
  if ((prefix && !prefixKey.test(prefix)) || (prefixes?.[0].text === ".")) return;
  if (names.some(({ text }) => !prefixKey.test(text))) return;
  const keys = names.map(({ text }) => prefix ? `${prefix}.${text}` : text);
  if (keys.some((value) => !key.test(value))) return;
  if (prefix) addLiteral(refs, prefixes[0], { keys });
  for (let i = 0; i < names.length; i++) addLiteral(refs, names[i], { keys: [keys[i]] });
}

function indexReferences(text) {
  const tokens = tokenize(text);
  const resolve = annotationResolver(tokens);
  const refs = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].value !== "@") continue;
    const type = qualifiedName(tokens, i + 1);
    if (type === undefined || tokens[type.next]?.value !== "(") continue;
    const close = tokens[type.next].close;
    if (close === undefined) continue;
    const annotation = resolve(type.name);
    const fields = annotationArguments(text, tokens, type.next, close);
    if (fields === undefined) continue;
    if (annotation?.mode === "prefix" || annotation?.mode === "condition") addLiteralReferences(refs, annotation.mode, fields);
    for (const [name, values] of fields) {
      const native = annotation?.mode === "placeholder" && annotation.fields.has(name);
      for (const literal of values) addPlaceholders(refs, literal, native);
    }
  }
  return refs.sort((a, b) => a.start - b.start);
}

// Offsets use JavaScript UTF-16 units, matching the coordinator's LSP positions.
export function configReferenceAt(source, range, { explicit = false } = {}) {
  if (source === undefined) return;
  const start = offsetOf(source.text, range?.start);
  const end = offsetOf(source.text, range?.end);
  if (start === undefined || end === undefined || end < start || range.start.line !== range.end.line) return;
  if (!indexed.has(source)) indexed.set(source, indexReferences(source.text));
  let found;
  for (const ref of indexed.get(source)) {
    const hitStart = explicit ? ref.actionStart : ref.start;
    const hitEnd = explicit ? ref.actionEnd : ref.end;
    if (hitStart > end) break;
    if ((!explicit && !ref.native) || start >= hitEnd || (start !== end && end === hitStart)) continue;
    if (found !== undefined) return; // A selection spanning several keys is ambiguous.
    found = ref;
  }
  if (found === undefined) return;
  const line = range.start.line;
  const lineStart = start - range.start.character;
  return { query: found.query, range: {
    start: { line, character: found.start - lineStart },
    end: { line, character: found.end - lineStart },
  } };
}

const routeMethods = new WeakMap();
const declarationModifiers = new Set(["public", "protected", "private", "abstract", "static", "final",
  "strictfp", "default", "synchronized", "native", "transient", "volatile"]);

function declarationPrefix(text, tokens, start, resolve) {
  const annotations = [];
  let next = start;
  for (; next < tokens.length;) {
    if (declarationModifiers.has(tokens[next].value)) { next++; continue; }
    if (tokens[next].value !== "@") break;
    const type = qualifiedName(tokens, next + 1);
    if (!type || type.name === "interface") break;
    const hasArgs = tokens[type.next]?.value === "(";
    const close = hasArgs ? tokens[type.next].close : undefined;
    if (hasArgs && close === undefined) break;
    const end = close ?? type.next - 1;
    annotations.push({ type: resolve(type.name)?.type, start: tokens[next].start, end: tokens[end].end,
      fields: hasArgs ? annotationArguments(text, tokens, type.next, close) : new Map() });
    next = end + 1;
  }
  return { annotations, next };
}

function mappingPath(fields, first = "path", alias = "value") {
  if (!fields || (alias && fields.has(first) && fields.has(alias))) return;
  const values = fields.get(first) ?? (alias ? fields.get(alias) : undefined);
  return values === undefined ? "" : values.length === 1 ? values[0].text : undefined;
}

function rangeAt(text, start, end) {
  const beginning = text.slice(0, start).split(/\r\n|\r|\n/);
  const position = { line: beginning.length - 1, character: beginning.at(-1).length };
  return { start: position, end: { ...position, character: position.character + end - start } };
}

function indexRoutes(text) {
  const tokens = tokenize(text);
  const resolve = annotationResolver(tokens);
  const routes = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].value !== "@") continue;
    const type = declarationPrefix(text, tokens, i, resolve);
    if (type.next <= i) continue;
    i = type.next - 1;
    const keyword = tokens[type.next]?.value;
    const name = tokens[type.next + 1]?.value;
    if (!identifier.test(name ?? "") || (keyword !== "interface" && keyword !== "class")) continue;
    const feign = type.annotations.find((ann) => ann.type === feignType);
    const controller = type.annotations.some((ann) => controllerTypes.has(ann.type));
    if (keyword === "interface" ? !feign : (!controller || feign)) continue;
    const classMappings = type.annotations.filter((ann) => ann.type === `${web}.RequestMapping`);
    if (classMappings.length > 1 || (feign && classMappings.length > 0)) continue;
    const classFields = classMappings.length === 1 ? classMappings[0].fields : new Map();
    if (!classFields || classFields.has("method")) continue;
    const base = feign ? mappingPath(feign.fields, "path", null) : mappingPath(classFields);
    const url = feign ? mappingPath(feign.fields, "url", null) : "";
    const service = feign ? mappingPath(feign.fields, "name") : "";
    if (base === undefined || url === undefined || service === undefined) continue;
    let open = type.next + 2;
    while (tokens[open] && !["{", ";", "}", "@"].includes(tokens[open].value)) open++;
    const close = tokens[open]?.value === "{" ? tokens[open].close : undefined;
    if (close === undefined) continue;
    for (let j = open + 1; j < close;) {
      const member = declarationPrefix(text, tokens, j, resolve);
      let k = member.next;
      while (k < close && !["(", "{", "=", ";", "@"].includes(tokens[k].value)) k++;
      const paren = tokens[k]?.value === "(" ? tokens[k].close : undefined;
      const method = paren !== undefined && k > member.next + 1 ? tokens[k - 1] : undefined;
      let terminator = paren === undefined ? k : paren + 1;
      while (terminator < close && ![";", "{", "@"].includes(tokens[terminator].value)) {
        terminator = (tokens[terminator].close ?? terminator) + 1;
      }
      const body = tokens[terminator]?.value;
      const mappings = member.annotations.filter((ann) => ann.type === `${web}.RequestMapping` || mappingMethods.has(ann.type));
      const mapping = mappings.length === 1 && mappings[0];
      const verb = mapping && mappingMethods.get(mapping.type);
      const route = verb && mappingPath(mapping.fields);
      if (verb && route !== undefined && method && identifier.test(method.value) && body === (feign ? ";" : "{")) {
        routes.push({ kind: feign ? "feign" : "controller", name, method: method.value, verb, base, route, url, service,
          mappingStart: mapping.start, mappingEnd: mapping.end, methodStart: method.start, methodEnd: method.end });
      }
      if (body === "@") j = terminator === j ? j + 1 : terminator;
      else j = (tokens[terminator]?.close ?? terminator) + 1;
    }
  }
  return routes;
}

function routesFor(source) {
  if (!routeMethods.has(source)) routeMethods.set(source, indexRoutes(source.text));
  return routeMethods.get(source);
}

export function feignMethodAt(source, range, { nameOnly = false } = {}) {
  if (!source?.text.includes("FeignClient")) return;
  const start = offsetOf(source.text, range?.start);
  const end = offsetOf(source.text, range?.end);
  if (start === undefined || end === undefined || start > end) return;
  const matches = routesFor(source).filter((route) => route.kind === "feign" &&
    ((start < route.methodEnd && end >= route.methodStart) ||
      (!nameOnly && start < route.mappingEnd && end >= route.mappingStart)));
  if (matches.length !== 1) return;
  const [method] = matches;
  return nameOnly ? { ...method, range: rangeAt(source.text, method.methodStart, method.methodEnd) } : method;
}

export function controllerMethodAtSymbol(source, position) {
  const offset = offsetOf(source.text, position);
  if (offset === undefined) return;
  const route = routesFor(source).find((route) => route.kind === "controller" &&
    offset >= route.mappingStart && offset < route.mappingEnd);
  return route && { ...route, range: rangeAt(source.text, route.methodStart, route.methodEnd) };
}
