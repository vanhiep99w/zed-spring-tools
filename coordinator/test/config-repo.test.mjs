import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import {
  expandConfigProfiles, findConfigDeclarations, listConfigProfiles, parseConfig, resolveConfigLookup,
  updateConfigSourceText,
} from "../src/config-repo.mjs";
import { configReferenceAt } from "../src/java-config-references.mjs";
import { LspDecoder } from "../src/lsp.mjs";
import { Coordinator } from "../src/main.mjs";

const COMMAND = "zed-spring-tools.find-config-declaration";
const JAVA = 'import org.springframework.beans.factory.annotation.Value; @Value("${payment.timeout:1s}")';
const CURSOR = { line: 0, character: JAVA.indexOf("timeout") + 1 };
const RANGE = { start: CURSOR, end: CURSOR };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spring config é "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (relative, text) => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  const source = write("payment/src/main/java/demo/Payment.java", JAVA);
  write("payment/pom.xml", "<project/>");
  fs.mkdirSync(path.join(root, "config-repo"));
  return { root, write, uri: pathToFileURL(source).href };
}

const bootProperties = (profile) => `spring.application.name=payment-service\nspring.profiles.active=${profile}\n`;
const bootYaml = (profile) => `spring:\n  application:\n    name: payment-service\n  profiles:\n    active: ${profile}\n`;

for (const yaml of ["yaml", "yml"]) {
  test(`Properties service finds the exact ${yaml.toUpperCase()} key without changing source files`, (t) => {
    const f = fixture(t);
    const service = f.write("payment/src/main/resources/application.properties", bootProperties("dev"));
    const text = "# config checkout\npayment:\n  timeout: 3s\n";
    const target = f.write(`config-repo/payment-service-dev.${yaml}`, text);
    f.write("config-repo/payment-service-uat.properties", "payment.timeout=5s\n");
    const lookup = resolveConfigLookup(f.root, "config-repo", f.uri);
    assert.deepEqual(lookup.profiles, ["dev"]);
    assert.deepEqual(findConfigDeclarations(lookup, lookup.profiles, "payment.timeout"), [{
      relativePath: `payment-service-dev.${yaml}`,
      uri: pathToFileURL(fs.realpathSync(target)).href,
      range: { start: { line: 2, character: 2 }, end: { line: 2, character: 2 } },
    }]);
    assert.equal(fs.readFileSync(target, "utf8"), text);
    assert.equal(fs.readFileSync(service, "utf8"), bootProperties("dev"));
    assert.deepEqual(fs.readdirSync(path.join(f.root, "config-repo")).sort(),
      [`payment-service-dev.${yaml}`, "payment-service-uat.properties"]);
  });

  test(`${yaml.toUpperCase()} service finds a key in profile and shared Properties files`, (t) => {
    const f = fixture(t);
    f.write(`payment/src/main/resources/application.${yaml}`, bootYaml("uat"));
    f.write("config-repo/application.properties", "# shared\n  payment.timeout = 1s\n");
    f.write("config-repo/payment-service-uat.properties", "payment.timeout=5s\n");
    f.write("config-repo/payment-service-dev.properties", "payment.timeout=3s\n");
    const lookup = resolveConfigLookup(f.root, "config-repo", f.uri);
    assert.deepEqual(lookup.profiles, ["uat"]);
    assert.deepEqual(findConfigDeclarations(lookup, lookup.profiles, "payment.timeout").map((x) =>
      [x.relativePath, x.range.start.line, x.range.start.character]), [
      ["payment-service-uat.properties", 0, 0], ["application.properties", 1, 2],
    ]);
  });
}

test("config lookup supports service folders without reading siblings or deeper paths", (t) => {
  const f = fixture(t);
  f.write("payment/application.yml", bootYaml("${PROFILE}"));
  f.write("config-repo/application.properties", "payment.timeout=1s\n");
  f.write("config-repo/application-uat.yaml", "payment.timeout: 5s\n");
  f.write("config-repo/payment-service/application.properties", "payment.timeout=2s\n");
  f.write("config-repo/payment-service/application-dev.yaml", "payment:\n  timeout: 3s\n");
  f.write("config-repo/payment-service/payment-service-dev.properties", "payment.timeout=4s\n");
  f.write("config-repo/payment-service/application-uat.yaml", "payment.timeout: 6s\n");
  f.write("config-repo/payment-service/deeper/application-prod.yaml", "unsupported: [do not read]\n");
  f.write("config-repo/orders-service/application-dev.yaml", "unsupported: [do not read]\n");
  f.write("config-repo/orders-service/application-prod.yaml", "payment.timeout: 9s\n");
  const lookup = resolveConfigLookup(f.root, "config-repo", f.uri);
  assert.deepEqual(listConfigProfiles(lookup), ["dev", "uat"]);
  const declarations = (profile) => findConfigDeclarations(lookup, profile === undefined ? [] : [profile], "payment.timeout").map((x) =>
    [x.relativePath, x.range.start.line, x.range.start.character]);
  assert.deepEqual(declarations("dev"), [
    ["payment-service/payment-service-dev.properties", 0, 0],
    ["payment-service/application-dev.yaml", 1, 2],
    ["payment-service/application.properties", 0, 0],
    ["application.properties", 0, 0],
  ]);
  assert.deepEqual(declarations("uat").map(([file]) => file), [
    "payment-service/application-uat.yaml", "payment-service/application.properties",
    "application-uat.yaml", "application.properties",
  ]);
  assert.deepEqual(declarations(undefined).map(([file]) => file), ["payment-service/application.properties", "application.properties"]);
});

test("config parsers keep real locations, filter mapping containers and handle supported quoting", () => {
  const properties = parseConfig("  payment\\.time\\\r\n   out : 3s\r\nencoded=\\u0061\n", "properties");
  assert.deepEqual(properties.map(({ key, value, line, column }) => [key, value, line, column]), [
    ["payment.timeout", "3s", 0, 2], ["encoded", "a", 2, 0],
  ]);
  const yaml = parseConfig("payment:\r\n  'timeout': '3s # retained' # ignored\r\nmessage: |\n  looks: like a key\n# comment\nnext: 1\n", "yaml");
  assert.deepEqual(yaml.map(({ key, value, line, column }) => [key, value, line, column]), [
    ["payment.timeout", "3s # retained", 1, 2], ["message", undefined, 2, 0], ["next", "1", 5, 0],
  ]);
  assert.throws(() => parseConfig("payment:\n  timeout: 3s\n   after: 2s\n", "yaml"), /invalid YAML indentation at line 3/);
  assert.throws(() => parseConfig("payment: {timeout: 3s}\n", "yaml"), /unsupported YAML syntax/);
  assert.throws(() => parseConfig("payment.timeout=\\uxxx\n", "properties"), /invalid Properties escape at line 1/);
});

test("profile defaults are not inferred from runtime placeholders or activated documents", (t) => {
  const f = fixture(t);
  f.write("payment/application.yml", bootYaml("${SPRING_PROFILES_ACTIVE}") +
    "---\nspring.config.activate.on-profile: uat\nspring.application.name: other-service\n");
  f.write("config-repo/payment-service-dev.yml", "payment.timeout: 3s\n");
  f.write("config-repo/payment-service-uat.yml", "payment.timeout: 5s\n");
  f.write("config-repo/unrelated-prod.yml", "payment.timeout: 9s\n");
  f.write("config-repo/application.properties", "payment.timeout=1s\n#---\nspring.config.activate.on-profile=uat\npayment.timeout=6s\n");
  const lookup = resolveConfigLookup(f.root, "config-repo", f.uri);
  assert.equal(lookup.name, "payment-service");
  assert.deepEqual(lookup.profiles, []);
  assert.deepEqual(listConfigProfiles(lookup), ["dev", "uat"]);
  assert.deepEqual(findConfigDeclarations(lookup, [], "payment.timeout").map((x) => x.range.start.line), [0]);
  assert.deepEqual(findConfigDeclarations(lookup, ["dev"], "payment.timeout").map((x) => x.range.start.line), [0, 0]);
  assert.deepEqual(findConfigDeclarations(lookup, ["uat"], "payment.timeout").map((x) => x.range.start.line), [0, 0, 3]);
  assert.deepEqual(findConfigDeclarations(lookup, ["uat"], "payment.unknown"), []);
});

test("lookup rejects missing config settings, cross-module inheritance and escaping paths", (t) => {
  const f = fixture(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "spring config outside "));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  f.write("application.properties", bootProperties("dev"));
  assert.throws(() => resolveConfigLookup(f.root, undefined, f.uri), /Set zed-spring-tools.configRepo/);
  assert.throws(() => resolveConfigLookup(f.root, outside, f.uri), /must be a relative directory/);
  assert.throws(() => resolveConfigLookup(f.root, "C:relative", f.uri), /must be a relative directory/);
  assert.throws(() => resolveConfigLookup(f.root, path.relative(f.root, outside), f.uri), /existing subdirectory/);
  assert.throws(() => resolveConfigLookup(f.root, "config-repo", f.uri), /No base application/);
  f.write("payment/application.properties", bootProperties("dev"));
  const lookup = resolveConfigLookup(f.root, "config-repo", f.uri);
  assert.throws(() => findConfigDeclarations(lookup, ["../../other"], "payment.timeout"), /literal profile/);
  f.write("config-repo/payment-service-dev.yml", "payment: {secret: should-not-be-in-error}\n");
  assert.throws(() => findConfigDeclarations(lookup, ["dev"], "payment.timeout"), (error) =>
    /Cannot read .*payment-service-dev.yml/.test(error.message) && !error.message.includes("should-not-be-in-error"));
});

test("lookup refuses linked repos and linked candidate files", { skip: process.platform === "win32" && "requires symbolic link permissions" }, (t) => {
  const f = fixture(t);
  f.write("payment/application.properties", bootProperties("dev"));
  const elsewhere = f.write("elsewhere/known.properties", "payment.timeout=secret\n");
  fs.symlinkSync(path.dirname(elsewhere), path.join(f.root, "repo-link"), "dir");
  assert.throws(() => resolveConfigLookup(f.root, "repo-link", f.uri), /cannot follow symlinks/);
  const lookup = resolveConfigLookup(f.root, "config-repo", f.uri);
  fs.symlinkSync(elsewhere, path.join(f.root, "config-repo", "payment-service-dev.properties"));
  assert.throws(() => findConfigDeclarations(lookup, ["dev"], "payment.timeout"), /cannot follow symlinks/);
  fs.unlinkSync(path.join(f.root, "config-repo", "payment-service-dev.properties"));
  fs.symlinkSync(path.dirname(elsewhere), path.join(f.root, "config-repo", "payment-service"), "dir");
  assert.throws(() => listConfigProfiles(lookup), /cannot follow symlinks/);
  assert.throws(() => findConfigDeclarations(lookup, ["dev"], "payment.timeout"), /cannot follow symlinks/);
});

test("code action recognizes UTF-16 cursor positions and applies incremental changes", () => {
  const text = `// old\r\n${JAVA}`;
  const before = updateConfigSourceText(undefined, 1, [{ text }]);
  const after = updateConfigSourceText(before, 2, [{
    range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } },
    text: "/* 😀 */ ",
  }]);
  const cursor = { line: 0, character: after.text.indexOf("timeout") + 1 };
  assert.deepEqual(configReferenceAt(after, { start: cursor, end: cursor })?.query, { keys: ["payment.timeout"] });
  assert.equal(configReferenceAt({ text: "//" + JAVA }, RANGE), undefined);
  const outside = { line: 0, character: 0 };
  assert.equal(configReferenceAt({ text: JAVA }, { start: outside, end: outside }), undefined);
  assert.equal(updateConfigSourceText(before, 2, [{ range: { start: { line: 5, character: 0 }, end: cursor }, text: "" }]), undefined);
});

const sourceAt = (text, token, options) => {
  const offset = text.indexOf(token);
  assert.notEqual(offset, -1, token);
  const lines = text.slice(0, offset).split(/\r\n|\r|\n/);
  const pos = { line: lines.length - 1, character: lines.at(-1).length };
  return configReferenceAt({ text }, { start: pos, end: pos }, options);
};

test("each supported annotation field indexes direct Spring placeholders", () => {
  const cases = [
    ["beans.factory.annotation", "Value", ["value"]],
    ["cloud.openfeign", "FeignClient", ["name", "value", "url", "path"]],
    ...["Request", "Get", "Post", "Put", "Patch", "Delete"].map((method) =>
      ["web.bind.annotation", `${method}Mapping`, ["value", "path"]]),
    ["scheduling.annotation", "Scheduled", ["cron", "zone", "fixedDelayString", "fixedRateString", "initialDelayString"]],
    ["kafka.annotation", "KafkaListener", ["topics", "groupId"]],
    ["amqp.rabbit.annotation", "RabbitListener", ["queues"]],
    ["jms.annotation", "JmsListener", ["destination"]],
    ["context.annotation", "PropertySource", ["value"]],
  ];
  for (const [pkg, annotation, fields] of cases) {
    for (const field of fields) {
      const text = `import org.springframework.${pkg}.${annotation};\n@${annotation}(${field} = "\${test.key:default}")`;
      assert.deepEqual(sourceAt(text, "test.key")?.query, { keys: ["test.key"] }, `${annotation}.${field}`);
      assert.equal(sourceAt(text, "default"), undefined);
    }
  }
  const array = ["import org.springframework.kafka.annotation.*;", "@KafkaListener(topics = {",
    '    "${topic.orders}", /* ignored */ "${topic.payments}",', "})"].join("\r\n");
  assert.deepEqual(sourceAt(array, "topic.payments"), {
    query: { keys: ["topic.payments"] }, range: { start: { line: 2, character: 40 }, end: { line: 2, character: 54 } },
  });
  assert.deepEqual(sourceAt('@org.springframework.context.annotation.PropertySource("classpath:/${app.region}/jobs.properties")',
    "app.region")?.query, { keys: ["app.region"] });
});

test("navigation rejects ambiguous or nonliteral Java references; custom direct placeholders are opt-in", () => {
  const texts = [
    '/* @Internal("${test.key}") */',
    '// @Internal("${test.key}")',
    'String text = "${test.key}";',
    'String text = """\n@Internal("${test.key}")\n""";',
    '@Internal("${test.key}" + SUFFIX)',
    '@Internal("${outer:${test.key}}")',
    '@Internal("#{\'${test.key}\'}")',
    '@Internal("\\\\${test.key}")',
    '@Internal("${test.key}"',
    'import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;\n' +
      '@ConditionalOnProperty(prefix = PREFIX, name = "test.key")',
  ];
  for (const text of texts) assert.equal(sourceAt(text, "test.key", { explicit: true }), undefined, text);
  for (const text of [
    'import demo.GetMapping; @GetMapping("${test.key}")',
    'import org.springframework.web.bind.annotation.*; @interface GetMapping {} @GetMapping("${test.key}")',
    'import org.springframework.web.bind.annotation.GetMapping; @GetMapping(headers = "${test.key}")',
    '@Internal(value = "${test.key}")',
  ]) {
    assert.equal(sourceAt(text, "test.key"), undefined, text);
    assert.deepEqual(sourceAt(text, "test.key", { explicit: true })?.query, { keys: ["test.key"] }, text);
  }
  const selection = '@Internal("${key.one}/${key.two}")';
  assert.equal(configReferenceAt({ text: selection }, {
    start: { line: 0, character: selection.indexOf("key.one") }, end: { line: 0, character: selection.indexOf("key.two") + 4 },
  }, { explicit: true }), undefined);
});

function protocol(t, f, settings = { "zed-spring-tools": { configRepo: "config-repo" } }, text = JAVA) {
  const zed = [];
  const spring = [];
  const decoder = new LspDecoder();
  const coordinator = new Coordinator({
    worktree: f.root,
    sendZed: (buf) => zed.push(...decoder.push(buf)),
    sendSpring: (buf) => spring.push(...new LspDecoder().push(buf)),
    requestTimeoutMs: 100,
  });
  t.after(() => coordinator.close());
  coordinator.observeZedMessage({ method: "workspace/didChangeConfiguration", params: { settings } });
  coordinator.observeZedMessage({ method: "textDocument/didOpen", params: {
    textDocument: { uri: f.uri, languageId: "java", text, version: 1 },
  } });
  const actions = async (context = {}, range = RANGE) => {
    coordinator.observeZedMessage({ id: 1, method: "textDocument/codeAction", params: {
      textDocument: { uri: f.uri }, range, context,
    } });
    await coordinator.handleSpringMessage({ id: 1, result: [] });
    return zed.pop().result;
  };
  const execute = (action) => coordinator.observeZedMessage({ id: 2, method: "workspace/executeCommand", params: action.command });
  const reply = async (method, result) => {
    const request = zed.findLast((m) => m.method === method && m.id !== undefined);
    assert.ok(request, method);
    assert.equal(coordinator.observeZedMessage({ id: request.id, result }), false);
    await new Promise((resolve) => setImmediate(resolve));
    return request;
  };
  return { zed, spring, coordinator, actions, execute, reply };
}

async function userAction(p) {
  const action = (await p.actions()).find((x) => x.command?.command === COMMAND);
  assert.equal(action?.title, "Spring Boot: Find config declaration");
  return action;
}

test("coordinator advertises local lookup even when Spring has no static executeCommand provider", async (t) => {
  const p = protocol(t, fixture(t));
  p.coordinator.observeZedMessage({ id: 3, method: "initialize", params: {} });
  await p.coordinator.handleSpringMessage({ id: 3, result: { capabilities: { codeActionProvider: true } } });
  const { capabilities } = p.zed.at(-1).result;
  assert.equal(capabilities.codeActionProvider, true);
  assert.equal(capabilities.definitionProvider, true);
  assert.ok(capabilities.executeCommandProvider.commands.includes(COMMAND));
});

const definitionRequest = (uri, position = CURSOR) => ({
  id: 4, method: "textDocument/definition", params: { textDocument: { uri }, position },
});

const exactLocation = (file, line, column) => ({
  uri: pathToFileURL(fs.realpathSync(file)).href,
  range: { start: { line, character: column }, end: { line, character: column } },
});

test("native definition links underline only the config key and return nested profile and root locations", async (t) => {
  const f = fixture(t);
  f.write("payment/application.properties", bootProperties("dev"));
  const profile = f.write("config-repo/payment-service/payment-service-dev.yml", "payment:\n  timeout: private-dev\n");
  const shared = f.write("config-repo/application.yaml", "payment:\n  timeout: private-shared\n");
  f.write("config-repo/payment-service/application-uat.properties", "payment.timeout=excluded-uat\n");
  const p = protocol(t, f);
  p.coordinator.observeZedMessage({ id: 3, method: "initialize", params: {
    capabilities: { textDocument: { definition: { linkSupport: true } } },
  } });
  const definitionProvider = { workDoneProgress: false };
  await p.coordinator.handleSpringMessage({ id: 3, result: { capabilities: { definitionProvider } } });
  assert.deepEqual(p.zed.pop().result.capabilities.definitionProvider, definitionProvider);
  assert.equal(p.coordinator.observeZedMessage(definitionRequest(f.uri)), false);
  const start = JAVA.indexOf("payment.timeout");
  const originSelectionRange = {
    start: { line: 0, character: start }, end: { line: 0, character: start + "payment.timeout".length },
  };
  assert.deepEqual(p.zed.map(({ id, result }) => ({ id, result })), [{
    id: 4,
    result: [profile, shared].map((file) => {
      const { uri, range } = exactLocation(file, 1, 2);
      return { originSelectionRange, targetUri: uri, targetRange: range, targetSelectionRange: range };
    }),
  }]);
  assert.deepEqual(p.spring, []);
  assert.doesNotMatch(JSON.stringify(p.zed), /private-dev|private-shared|excluded-uat/);
});

test("multiline Feign and mapping references use local definitions, while a custom annotation requires the Code Action", async (t) => {
  const f = fixture(t);
  f.write("payment/application.properties", bootProperties("dev"));
  const target = f.write("config-repo/payment-service-dev.properties", "api.url=http://localhost:8081\napi.prefix=/v1\napi.path=payments\n");
  const java = [
    "import org.springframework.cloud.openfeign.FeignClient;",
    "import org.springframework.web.bind.annotation.GetMapping;",
    "@FeignClient(",
    '    name = "payment", url = "${api.url}")',
    "interface Client {",
    '    @GetMapping(path = "${api.prefix:/v1}/${api.path}/{id}")',
    '    @InternalRoute("${api.path}")',
    "    String get();",
    "}",
  ];
  const p = protocol(t, f, undefined, java.join("\r\n"));
  const pos = (line, needle) => ({ line, character: java[line].indexOf(needle) + 1 });
  for (const [line, token, targetLine] of [[3, "api.url", 0], [5, "api.prefix", 1], [5, "api.path", 2]]) {
    assert.equal(p.coordinator.observeZedMessage(definitionRequest(f.uri, pos(line, token))), false);
    assert.deepEqual(p.zed.pop().result, [exactLocation(target, targetLine, 0)]);
  }
  for (const [line, token] of [[5, "{id}"], [6, "api.path"]]) {
    assert.equal(p.coordinator.observeZedMessage(definitionRequest(f.uri, pos(line, token))), true);
  }
  const custom = pos(6, "api.path");
  const action = (await p.actions({}, { start: custom, end: custom })).find((item) => item.command?.command === COMMAND);
  assert.equal(action?.title, "Spring Boot: Find config declaration");
  p.execute(action);
  const request = await p.reply("window/showDocument", { success: true });
  assert.deepEqual(request.params.selection, exactLocation(target, 2, 0).range);
});

test("literal Boot annotations search segment descendants or exact qualified condition keys", async (t) => {
  const f = fixture(t);
  f.write("payment/application.properties", bootProperties("dev"));
  const target = f.write("config-repo/payment-service-dev.properties", [
    "payment.enabled=true", "payment.feature.active=true", "payment.extra=false", "paymentx.enabled=false",
    "payment[0].id=first", "active=unqualified", "application.feature=true", "payment=not-a-descendant",
  ].join("\n"));
  const java = [
    "import org.springframework.boot.context.properties.ConfigurationProperties;",
    "import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;",
    '@ConfigurationProperties(prefix = "payment")',
    '@ConditionalOnProperty(prefix = "payment.", name = {"enabled", "feature.active"})',
    "class PaymentConfig {}",
    '@ConditionalOnProperty("application.feature") class Flag {}',
  ];
  const p = protocol(t, f, undefined, java.join("\n"));
  const pos = (line, needle) => ({ line, character: java[line].indexOf(needle) + 1 });
  for (const [line, token, locations] of [
    [2, "payment", [0, 1, 2, 4]], [3, "payment", [0, 1]], [3, "feature.active", [1]],
    [5, "application.feature", [6]],
  ]) {
    assert.equal(p.coordinator.observeZedMessage(definitionRequest(f.uri, pos(line, token))), false);
    assert.deepEqual(p.zed.pop().result, locations.map((row) => exactLocation(target, row, 0)));
  }
  const name = pos(3, "feature.active");
  const action = (await p.actions({}, { start: name, end: name })).find((item) => item.command?.command === COMMAND);
  p.execute(action);
  const request = await p.reply("window/showDocument", { success: true });
  assert.deepEqual(request.params.selection, exactLocation(target, 1, 0).range);
});

test("definition returns a plain location when links are not negotiated and re-reads the saved profile", (t) => {
  const f = fixture(t);
  const app = "payment/application.yaml";
  f.write(app, bootYaml("uat"));
  const uat = f.write("config-repo/payment-service-uat.properties", "# config\n  payment.timeout=5s\n");
  const dev = f.write("config-repo/payment-service-dev.properties", "payment.timeout=3s\n");
  const p = protocol(t, f);
  assert.equal(p.coordinator.observeZedMessage(definitionRequest(f.uri)), false);
  assert.deepEqual(p.zed.pop().result, [exactLocation(uat, 1, 2)]);
  f.write(app, bootYaml("dev"));
  assert.equal(p.coordinator.observeZedMessage(definitionRequest(f.uri)), false);
  assert.deepEqual(p.zed.pop().result, [exactLocation(dev, 0, 0)]);
});

test("definition never asks for a profile; unresolved profiles navigate to base files only", (t) => {
  const f = fixture(t);
  f.write("payment/application.properties", bootProperties("${PROFILE}"));
  const shared = f.write("config-repo/application.properties", "payment.timeout=1s\n");
  f.write("config-repo/payment-service-dev.properties", "payment.timeout=3s\n");
  const p = protocol(t, f);
  assert.equal(p.coordinator.observeZedMessage(definitionRequest(f.uri)), false);
  assert.deepEqual(p.zed.map(({ result }) => result), [[exactLocation(shared, 0, 0)]]);
  fs.rmSync(shared);
  assert.equal(p.coordinator.observeZedMessage(definitionRequest(f.uri)), true);
  assert.equal(p.zed.length, 1);
});

test("definition misses and non-keys go to Spring unchanged without popups", async (t) => {
  const f = fixture(t);
  f.write("payment/application.properties", bootProperties("dev"));
  const p = protocol(t, f);
  const active = "config-repo/payment-service-dev.yml";
  f.write(active, "payment.timeout: 3s\n");
  assert.equal(p.coordinator.observeZedMessage(definitionRequest(f.uri, {
    line: 0, character: JAVA.indexOf("1s"),
  })), true);
  assert.equal(p.coordinator.observeZedMessage(definitionRequest(f.uri, { line: 0, character: 3 })), true);
  f.write(active, "payment.other: 3s\n");
  assert.equal(p.coordinator.observeZedMessage(definitionRequest(f.uri)), true);
  f.write(active, "payment: {timeout: private-value}\n");
  assert.equal(p.coordinator.observeZedMessage(definitionRequest(f.uri)), true);
  assert.deepEqual(p.zed, []);
  const fromSpring = { id: 4, result: [{ uri: f.uri, range: RANGE }] };
  await p.coordinator.handleSpringMessage(fromSpring);
  assert.deepEqual(p.zed, [fromSpring]);
});

test("definition degrades silently instead of replacing many declarations with a partial list", (t) => {
  const f = fixture(t);
  f.write("payment/application.properties", bootProperties("dev"));
  f.write("config-repo/payment-service-dev.properties", "payment.timeout=3s\n".repeat(65));
  const p = protocol(t, f);
  assert.equal(p.coordinator.observeZedMessage(definitionRequest(f.uri)), true);
  assert.deepEqual(p.zed, []);
});

test("a broad Boot prefix does not return partial results in either navigation route", async (t) => {
  const f = fixture(t);
  f.write("payment/application.properties", bootProperties("dev"));
  f.write("config-repo/payment-service-dev.properties", Array.from({ length: 257 }, (_, i) => `limits.key-${i}=value\n`).join(""));
  const text = 'import org.springframework.boot.context.properties.ConfigurationProperties; @ConfigurationProperties("limits")';
  const p = protocol(t, f, undefined, text);
  const pos = { line: 0, character: text.indexOf('"limits"') + 1 };
  assert.equal(p.coordinator.observeZedMessage(definitionRequest(f.uri, pos)), true);
  assert.deepEqual(p.zed, []);
  const action = (await p.actions({}, { start: pos, end: pos })).find((item) => item.command?.command === COMMAND);
  p.execute(action);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(p.zed.map(({ method }) => method), [undefined, "window/showMessage"]);
  assert.match(p.zed.at(-1).params.message, /Too many matching declarations/);
});

test("Code Action acknowledges then uses public ShowDocument without sending secrets to either peer", async (t) => {
  const f = fixture(t);
  f.write("payment/application.yaml", bootYaml("dev"));
  const target = f.write("config-repo/payment-service-dev.yml", "payment:\n  timeout: private-value\n");
  const p = protocol(t, f);
  const action = await userAction(p);
  assert.ok(!(await p.actions({ only: ["quickfix"] })).some((x) => x.command?.command === COMMAND));
  assert.equal(p.zed.length, 0);
  assert.equal(p.execute(action), false);
  assert.equal(p.zed[0].id, 2);
  const request = await p.reply("window/showDocument", { success: true });
  assert.equal(request.params.uri, pathToFileURL(fs.realpathSync(target)).href);
  assert.equal(request.params.external, false);
  assert.deepEqual(request.params.selection.start, { line: 1, character: 2 });
  assert.equal(p.zed.some((m) => m.method === "window/showMessage"), false);
  assert.deepEqual(p.spring, []);
  assert.doesNotMatch(JSON.stringify(p.zed), /private-value/);
});

test("Code Action discovers nested profiles and distinguishes the same file name in two folders", async (t) => {
  const f = fixture(t);
  f.write("payment/application.properties", bootProperties("${PROFILE}"));
  const nested = f.write("config-repo/payment-service/application-dev.properties", "payment.timeout=service-dev\n");
  f.write("config-repo/application-dev.properties", "payment.timeout=shared-dev\n");
  f.write("config-repo/payment-service/payment-service-uat.properties", "payment.timeout=uat\n");
  const p = protocol(t, f);
  p.execute(await userAction(p));
  const profiles = await p.reply("window/showMessageRequest", { title: "Profile: dev" });
  assert.deepEqual(profiles.params.actions.map(({ title }) => title), ["Profile: dev", "Profile: uat", "Base files only"]);
  const duplicate = await p.reply("window/showMessageRequest", { title: "payment-service/application-dev.properties:1:1" });
  assert.deepEqual(duplicate.params.actions.map(({ title }) => title), [
    "payment-service/application-dev.properties:1:1", "application-dev.properties:1:1",
  ]);
  const navigation = await p.reply("window/showDocument", { success: false });
  assert.equal(navigation.params.uri, exactLocation(nested, 0, 0).uri);
  assert.match(p.zed.at(-1).params.message, /Zed did not open payment-service\/application-dev.properties:1/);
});

test("stale Code Action, missing settings and missing property produce distinct outcomes", async (t) => {
  const f = fixture(t);
  f.write("payment/application.properties", bootProperties("dev"));
  f.write("config-repo/application.properties", "other.property=true\n");
  const p = protocol(t, f, {});
  const action = await userAction(p);
  p.execute(action);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(p.zed.at(-1).params.message, /Set zed-spring-tools.configRepo/);
  p.coordinator.observeZedMessage({ method: "workspace/didChangeConfiguration", params: { settings: {
    "zed-spring-tools": { configRepo: "config-repo" },
  } } });
  p.execute(action);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(p.zed.at(-1).params.message, /No matching declaration/);
  p.coordinator.observeZedMessage({ method: "textDocument/didChange", params: {
    textDocument: { uri: f.uri, version: 2 }, contentChanges: [{ text: JAVA.replace("timeout", "delay") }],
  } });
  p.execute(action);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(p.zed.at(-1).params.message, /property reference changed/);
  assert.equal(p.zed.some((m) => m.method === "window/showDocument"), false);
});

test("configSearchPaths expands app and profile segments, keeps the repo root, and skips siblings", (t) => {
  const f = fixture(t);
  f.write("payment/application.properties", bootProperties("dev,uat"));
  f.write("config-repo/application.properties", "payment.timeout=root\n");
  f.write("config-repo/dev/payment-service/application.yaml", "payment:\n  timeout: dev\n");
  f.write("config-repo/uat/payment-service/application.properties", "payment.timeout=uat\n");
  f.write("config-repo/prod/orders-service/application.yaml", "payment.timeout: unrelated\n");
  f.write("config-repo/dev/orders-service/application.yaml", "payment: {timeout: unrelated}\n");
  f.write("config-repo/dev/payment-service/application-uat.yml", "payment.timeout: must-not-mix-folders\n");
  f.write("config-repo/payment-service/application-dev.properties", "payment.timeout=default-layout-not-configured\n");
  const paths = ["{profile}/{application}"];
  const lookup = resolveConfigLookup(f.root, "config-repo", f.uri, paths);
  assert.deepEqual(lookup.profiles, ["dev", "uat"]);
  assert.deepEqual(listConfigProfiles(lookup), ["dev", "uat"]);
  const pathsFor = (profiles) => findConfigDeclarations(lookup, profiles, "payment.timeout").map((x) => x.relativePath);
  assert.deepEqual(pathsFor(lookup.profiles), [
    "dev/payment-service/application.yaml", "uat/payment-service/application.properties", "application.properties",
  ]);
  assert.deepEqual(pathsFor([]), ["application.properties"]);
  for (const invalid of [["../{application}"], ["/abs"], ["env/*"], ["{profile}/{profile}"], "{application}"]) {
    assert.throws(() => resolveConfigLookup(f.root, "config-repo", f.uri, invalid), /configSearchPaths/);
  }
});

test("active profile lists expand includes and groups, including cycles and document expressions", (t) => {
  const f = fixture(t);
  f.write("payment/application.yaml", `spring:
  application:
    name: payment-service
  profiles:
    active: [dev, 'uat']
    include:
      - common
    group:
      uat: [integration, dev]
      dev:
        - metrics
      metrics: [dev]
`);
  f.write("config-repo/payment-service-integration.properties", "payment.timeout=integration\n");
  f.write("config-repo/payment-service-metrics.properties", "payment.timeout=metrics\n");
  f.write("config-repo/payment-service-common.properties", "payment.timeout=common\n");
  f.write("config-repo/application.yml", `spring.config.activate.on-profile: '(dev | prod) & !test'
payment.timeout: included
---
spring.config.activate.on-profile: 'dev & test'
payment.timeout: not-included
---
spring.config.activate.on-profile: [prod, uat]
payment.timeout: included
`);
  const lookup = resolveConfigLookup(f.root, "config-repo", f.uri);
  assert.deepEqual(lookup.profiles, ["common", "dev", "metrics", "uat", "integration"]);
  assert.deepEqual(expandConfigProfiles(lookup, ["uat"]), ["common", "uat", "integration", "dev", "metrics"]);
  assert.deepEqual(findConfigDeclarations(lookup, lookup.profiles, "payment.timeout").map((x) => [x.relativePath, x.range.start.line]), [
    ["payment-service-common.properties", 0], ["payment-service-metrics.properties", 0],
    ["payment-service-integration.properties", 0], ["application.yml", 1], ["application.yml", 7],
  ]);
});

test("Properties supports indexed profiles and uses explicit default only when active is not declared", (t) => {
  const f = fixture(t);
  const application = "payment/application.properties";
  f.write(application, "spring.application.name=payment-service\nspring.profiles.default=uat\nspring.profiles.include[0]=common\n");
  assert.deepEqual(resolveConfigLookup(f.root, "config-repo", f.uri).profiles, ["common", "uat"]);
  f.write(application, "spring.application.name=payment-service\nspring.profiles.active[0]=dev\nspring.profiles.active[1]=test\nspring.profiles.group.dev[0]=metrics\n");
  assert.deepEqual(resolveConfigLookup(f.root, "config-repo", f.uri).profiles, ["dev", "metrics", "test"]);
  f.write(application, "spring.application.name=payment-service\nspring.profiles.active=${DEPLOY_PROFILE}\nspring.profiles.default=uat\n");
  assert.deepEqual(resolveConfigLookup(f.root, "config-repo", f.uri).profiles, []);
});

test("local imports resolve relative to the declaring file, with variants, lists and cycles", (t) => {
  const f = fixture(t);
  f.write("payment/src/main/resources/application.yaml", `spring.config.import:
  - boot/settings.properties
  - optional:missing.yaml
  - optional:configserver:https://example.invalid
`);
  f.write("payment/src/main/resources/boot/settings.properties", bootProperties("dev") + "spring.config.import=extra.yml\n");
  f.write("payment/src/main/resources/boot/extra.yml", "payment:\n  timeout: base\nspring.config.import: settings.properties\n");
  f.write("payment/src/main/resources/boot/extra-dev.yml", "payment.timeout: variant\n");
  f.write("payment/src/main/resources/boot/extra-uat.yml", "payment.timeout: not-selected\n");
  f.write("payment/src/main/resources/application-dev.properties", "spring.config.import=boot/dev-only.properties\n");
  f.write("payment/src/main/resources/boot/dev-only.properties", "payment.timeout=service-dev-only\n");
  f.write("config-repo/application.properties", "spring.config.import=overrides/timeout.yaml\n");
  f.write("config-repo/overrides/timeout.yaml", "# shared\npayment.timeout: shared-import\n");
  const lookup = resolveConfigLookup(f.root, "config-repo", f.uri);
  assert.deepEqual(lookup.profiles, ["dev"]);
  assert.deepEqual(findConfigDeclarations(lookup, lookup.profiles, "payment.timeout").map((x) => [x.relativePath, x.range.start.line]), [
    ["overrides/timeout.yaml", 1],
    ["./payment/src/main/resources/boot/extra.yml", 1],
    ["./payment/src/main/resources/boot/extra-dev.yml", 0],
    ["./payment/src/main/resources/boot/dev-only.properties", 0],
  ]);
});

test("a required missing import and an import leaving its boundary are not ordinary misses", (t) => {
  const f = fixture(t);
  f.write("payment/application.properties", bootProperties("dev"));
  const lookup = resolveConfigLookup(f.root, "config-repo", f.uri);
  const file = "config-repo/application.properties";
  f.write(file, "spring.config.import=missing.properties\n");
  assert.throws(() => findConfigDeclarations(lookup, lookup.profiles, "payment.timeout"), /required relative.*not found/);
  f.write("outside.yaml", "payment.timeout: private\n");
  f.write(file, "spring.config.import=optional:../outside.yaml\n");
  assert.throws(() => findConfigDeclarations(lookup, lookup.profiles, "payment.timeout"), /escapes its service or config repo/);
  f.write(file, "spring.config.import=optional:.git/config.yaml\n");
  assert.throws(() => findConfigDeclarations(lookup, lookup.profiles, "payment.timeout"), /hidden directory/);
});

test("YAML lists flatten scalar and object items to indexed keys and retain source lines", (t) => {
  const f = fixture(t);
  f.write("payment/application.properties", bootProperties("dev"));
  const target = f.write("config-repo/application.yaml", `payment:
  endpoints:
    - url: https://payments.example.invalid
      tags: [first, 'one,two']
    - url: https://fallback.example.invalid
  protocols:
  - TLSv1.3
  - TLSv1.2
`);
  const lookup = resolveConfigLookup(f.root, "config-repo", f.uri);
  for (const [key, line, column] of [
    ["payment.endpoints[1].url", 4, 6], ["payment.endpoints[0].tags[1]", 3, 6], ["payment.protocols[0]", 6, 2],
  ]) {
    const [location] = findConfigDeclarations(lookup, lookup.profiles, key);
    assert.deepEqual({ uri: location?.uri, range: location?.range }, exactLocation(target, line, column));
  }
  assert.throws(() => parseConfig("item: &anchor hello\n", "yaml"), /unsupported YAML/);
});

test("workspace search paths take effect for both Ctrl-click and Code Action", async (t) => {
  const f = fixture(t);
  f.write("payment/application.properties", bootProperties("uat"));
  const file = f.write("config-repo/uat/payment-service/application.yaml", "payment.timeout: selected\n");
  const p = protocol(t, f, { "zed-spring-tools": { configRepo: "config-repo", configSearchPaths: ["{profile}/{application}"] } });
  assert.equal(p.coordinator.observeZedMessage(definitionRequest(f.uri)), false);
  assert.deepEqual(p.zed.pop().result, [exactLocation(file, 0, 0)]);
  p.execute(await userAction(p));
  const navigation = await p.reply("window/showDocument", { success: true });
  assert.equal(navigation.params.uri, exactLocation(file, 0, 0).uri);
});
