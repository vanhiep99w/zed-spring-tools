import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { LspDecoder } from "../src/lsp.mjs";
import { Coordinator } from "../src/main.mjs";

const COMMAND = "zed-spring-tools.go-to-api-implementation";
const FEIGN = [
  "import org.springframework.cloud.openfeign.FeignClient;",
  "import org.springframework.web.bind.annotation.GetMapping;",
  '@FeignClient(name = "payments", url = "${client.url:http://localhost:8082}", path = "/internal")',
  "interface PaymentClient {",
  '  @GetMapping("${client.route}/{id}")',
  "  String find(long id);",
  "}",
].join("\n");

function controller(route, verb = "Get") {
  return [
    "import org.springframework.web.bind.annotation.*;",
    '@RestController @RequestMapping("/internal")',
    "class PaymentController {",
    `  @${verb}Mapping("${route}/{paymentId}")`,
    '  String get(long id) { return "demo"; }',
    "}",
  ].join("\n");
}

function fixture(t, text = FEIGN) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "api navigation "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = (relative, content) => {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    return pathToFileURL(fs.realpathSync(target)).href;
  };
  const src = file("orders/src/PaymentClient.java", text);
  file("orders/application.properties", "spring.application.name=orders\nspring.profiles.active=dev\n");
  file("payments/application.properties", "spring.application.name=payments\nspring.profiles.active=dev\nserver.port=8082\n");
  file("config-repo/orders-dev.properties", "client.route=/v1/payments\n");
  const zed = [];
  const spring = [];
  const coordinator = new Coordinator({
    worktree: root, requestTimeoutMs: 500,
    sendSpring: (buf) => spring.push(...new LspDecoder().push(buf)),
    sendZed: (buf) => zed.push(...new LspDecoder().push(buf)),
  });
  t.after(() => coordinator.close());
  coordinator.observeZedMessage({ method: "workspace/didChangeConfiguration", params: {
    settings: { "zed-spring-tools": { configRepo: "config-repo" } },
  } });
  coordinator.observeZedMessage({ method: "textDocument/didOpen", params: {
    textDocument: { uri: src, text, version: 1, languageId: "java" },
  } });
  const actions = async (position = { line: 5, character: 10 }) => {
    coordinator.observeZedMessage({ id: 10, method: "textDocument/codeAction", params: {
      textDocument: { uri: src }, range: { start: position, end: position }, context: {},
    } });
    await coordinator.handleSpringMessage({ id: 10, result: [] });
    return zed.pop().result;
  };
  const exec = async () => {
    const action = (await actions()).find((entry) => entry.command?.command === COMMAND);
    assert.equal(action?.title, "Spring Boot: Go to API implementation");
    assert.equal(coordinator.observeZedMessage({ id: 11, method: "workspace/executeCommand", params: action.command }), false);
    assert.deepEqual(zed.pop(), { jsonrpc: "2.0", id: 11, result: null });
  };
  const returnSymbols = async (result) => {
    const request = spring.shift();
    assert.equal(request?.method, "workspace/symbol");
    assert.deepEqual(request.params, { query: "@/" });
    await coordinator.handleSpringMessage({ id: request.id, result });
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { file, src, coordinator, zed, spring, actions, exec, returnSymbols };
}

function symbol(uri, pathLabel, method = "GET", line = 3) {
  return { name: `@${pathLabel} -- ${method}`, kind: 6, location: {
    uri, range: { start: { line, character: 2 }, end: { line, character: 35 } },
  } };
}

test("Feign action jumps to the controller method when two local files agree", async (t) => {
  const f = fixture(t);
  f.file("config-repo/orders.properties", "client.route=/v1/payments\n");
  const target = f.file("payments/src/PaymentController.java", controller("/v1/payments"));
  const wrongVerb = f.file("payments/src/PostController.java", controller("/v1/payments", "Post"));
  await f.exec();
  await f.returnSymbols([
    symbol(f.src, "/internal/v1/payments/{id}", "GET", 4),
    symbol(wrongVerb, "/internal/v1/payments/{paymentId}", "POST"),
    symbol(target, "/internal/v1/payments/{paymentId}"),
    symbol(target, "/internal/v1/payments/{paymentId}"),
  ]);
  assert.deepEqual(f.zed.map((message) => message.method), ["window/showDocument"]);
  assert.equal(f.zed[0].params.uri, target);
  assert.deepEqual(f.zed[0].params.selection, {
    start: { line: 4, character: 9 }, end: { line: 4, character: 12 },
  });
  f.coordinator.observeZedMessage({ id: f.zed[0].id, result: { success: true } });
});

test("different local route variants offer both controller methods with config provenance", async (t) => {
  const f = fixture(t);
  f.file("config-repo/orders.properties", "client.route=/v2/payments\n");
  f.file("config-repo/orders-uat.properties", "client.route=/foreign\n");
  const first = f.file("payments/src/FirstController.java", controller("/v1/payments"));
  const second = f.file("payments/src/SecondController.java", controller("/v2/payments"));
  const other = f.file("payments/src/UatController.java", controller("/foreign"));
  await f.exec();
  await f.returnSymbols([
    symbol(first, "/internal/v1/payments/{paymentId}"), symbol(second, "/internal/v2/payments/{paymentId}"),
    symbol(other, "/internal/foreign/{paymentId}"),
  ]);
  assert.deepEqual(f.zed.map(({ method }) => method), ["window/showMessageRequest"]);
  const picker = f.zed.shift();
  const labels = picker.params.actions.map(({ title }) => title);
  assert.equal(labels.length, 2);
  assert.match(labels[0], /GET \/internal\/v1\/payments\/\{id\}.*FirstController.java.*orders-dev.properties/);
  assert.match(labels[1], /GET \/internal\/v2\/payments\/\{id\}.*SecondController.java.*orders.properties/);
  f.coordinator.observeZedMessage({ id: picker.id, result: { title: labels[1] } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.zed[0].method, "window/showDocument");
  assert.equal(f.zed[0].params.uri, second);
  f.coordinator.observeZedMessage({ id: f.zed[0].id, result: { success: false } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(f.zed[1].params.message, /Zed did not open payments\/src\/SecondController.java:5/);
});

test("multiple caller and controller variants can converge on the same indexed method", async (t) => {
  const f = fixture(t);
  f.file("config-repo/orders.properties", "client.route=/v2/payments\n");
  f.file("config-repo/payments-dev.properties", "payment.api=/v1/payments\n");
  f.file("payments/application-dev.yaml", "payment:\n  api: /v2/payments\n");
  const target = f.file("payments/src/PaymentController.java", controller("${payment.api}"));
  await f.exec();
  await f.returnSymbols([symbol(target, "/internal/${payment.api}/{paymentId}")]);
  assert.deepEqual(f.zed.map(({ method }) => method), ["window/showDocument"]);
  assert.equal(f.zed[0].params.uri, target);
  f.coordinator.observeZedMessage({ id: f.zed[0].id, result: { success: true } });
});

test("Feign without an explicit URL prefers the matching service name for a duplicate route", async (t) => {
  const f = fixture(t, FEIGN.replace(', url = "${client.url:http://localhost:8082}"', ''));
  f.file("other/application.properties", "spring.application.name=other\n");
  const wrong = f.file("other/src/Other.java", controller("/v1/payments"));
  const right = f.file("payments/src/PaymentController.java", controller("/v1/payments"));
  await f.exec();
  await f.returnSymbols([symbol(wrong, "/internal/v1/payments/{paymentId}"), symbol(right, "/internal/v1/payments/{paymentId}")]);
  assert.equal(f.zed[0].method, "window/showDocument");
  assert.equal(f.zed[0].params.uri, right);
  f.coordinator.observeZedMessage({ id: f.zed[0].id, result: { success: true } });
});

test("route-only matches require confirmation, and non-controller Spring symbols cannot become targets", async (t) => {
  const f = fixture(t);
  const other = f.file("other/src/Other.java", controller("/v1/payments"));
  const unrelatedFeign = f.file("payments/src/OtherClient.java", FEIGN.replace("${client.route}", "/v1/payments"));
  await f.exec();
  await f.returnSymbols([
    symbol(unrelatedFeign, "/internal/v1/payments/{id}", "GET", 4), symbol(other, "/internal/v1/payments/{paymentId}"),
    symbol("file:///not-in-this-worktree/Unsafe.java", "/internal/v1/payments/{id}"),
  ]);
  assert.deepEqual(f.zed.map(({ method }) => method), ["window/showMessageRequest"]);
  assert.match(f.zed[0].params.message, /could not be confirmed/);
  assert.equal(f.zed[0].params.actions.length, 1);
  assert.match(f.zed[0].params.actions[0].title, /other\/src\/Other.java/);
  f.coordinator.observeZedMessage({ id: f.zed[0].id, result: null });
});

test("incomplete config stops the lookup without forwarding config values or querying symbols", async (t) => {
  const f = fixture(t, FEIGN.replace('path = "/internal"', 'path = "${secret.base}"'));
  await f.exec();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.spring, []);
  assert.equal(f.zed[0].method, "window/showMessage");
  assert.match(f.zed[0].params.message, /No literal local value is available for secret.base/);
});

test("split conflicts do not fabricate cross-document route combinations", async (t) => {
  const f = fixture(t, FEIGN.replace('path = "/internal"', 'path = "${client.base}"'));
  f.file("config-repo/orders.properties", "client.base=/one\nclient.route=/v2/payments\n");
  f.file("config-repo/application.properties", "client.base=/different\n");
  await f.exec();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.spring, []);
  assert.match(f.zed[0].params.message, /split across config documents/);
});

test("source edits while Spring is answering cannot jump using the old Feign action", async (t) => {
  const f = fixture(t);
  const target = f.file("payments/src/PaymentController.java", controller("/v1/payments"));
  await f.exec();
  f.coordinator.observeZedMessage({ method: "textDocument/didChange", params: {
    textDocument: { uri: f.src, version: 2 }, contentChanges: [{ text: FEIGN.replace("find", "changed") }],
  } });
  await f.returnSymbols([symbol(target, "/internal/v1/payments/{paymentId}")]);
  assert.deepEqual(f.zed, []);
});

const implementationRequest = (uri, position = { line: 5, character: 10 }) => ({
  id: 24, method: "textDocument/implementation", params: { textDocument: { uri }, position },
});

test("native Go to Implementation returns a controller method location without a Code Action or prompt", async (t) => {
  const f = fixture(t);
  const target = f.file("payments/src/PaymentController.java", controller("/v1/payments"));
  assert.equal(f.coordinator.observeZedMessage(implementationRequest(f.src)), false);
  await f.returnSymbols([symbol(target, "/internal/v1/payments/{paymentId}")]);
  assert.deepEqual(f.zed, [{ jsonrpc: "2.0", id: 24, result: [{ uri: target, range: {
    start: { line: 4, character: 9 }, end: { line: 4, character: 12 },
  } }] }]);
});

test("native navigation returns multiple confirmed methods to Zed without opening one", async (t) => {
  const f = fixture(t);
  f.file("config-repo/orders.properties", "client.route=/v2/payments\n");
  const first = f.file("payments/src/First.java", controller("/v1/payments"));
  const second = f.file("payments/src/Second.java", controller("/v2/payments"));
  assert.equal(f.coordinator.observeZedMessage(implementationRequest(f.src)), false);
  await f.returnSymbols([symbol(first, "/internal/v1/payments/{id}"), symbol(second, "/internal/v2/payments/{id}")]);
  assert.equal(f.zed.length, 1);
  assert.deepEqual(f.zed[0].result.map(({ uri }) => uri), [first, second]);
});

test("native navigation does not directly open a route-only match", async (t) => {
  const f = fixture(t);
  const target = f.file("other/src/Other.java", controller("/v1/payments"));
  assert.equal(f.coordinator.observeZedMessage(implementationRequest(f.src)), false);
  await f.returnSymbols([symbol(target, "/internal/v1/payments/{id}")]);
  assert.equal(f.zed[0].result, null);
  assert.equal(f.zed[1].method, "window/showMessage");
  assert.match(f.zed[1].params.message, /Code Action/);
});

test("cancelled native navigation cannot publish a later controller result", async (t) => {
  const f = fixture(t);
  const target = f.file("payments/src/PaymentController.java", controller("/v1/payments"));
  assert.equal(f.coordinator.observeZedMessage(implementationRequest(f.src)), false);
  assert.equal(f.coordinator.observeZedMessage({ method: "$/cancelRequest", params: { id: 24 } }), false);
  await f.returnSymbols([symbol(target, "/internal/v1/payments/{id}")]);
  assert.equal(f.zed.length, 1);
  assert.equal(f.zed[0].error.code, -32800);
});

test("ordinary Java implementation requests preserve upstream LSP routing when available", async (t) => {
  const f = fixture(t);
  const request = implementationRequest(f.src, { line: 0, character: 0 });
  f.coordinator.observeZedMessage({ id: 1, method: "initialize", params: {} });
  await f.coordinator.handleSpringMessage({ id: 1, result: { capabilities: {} } });
  assert.equal(f.zed.pop().result.capabilities.implementationProvider, true);
  assert.equal(f.coordinator.observeZedMessage(request), false);
  assert.equal(f.zed.pop().result, null);
  await f.coordinator.handleSpringMessage({ id: "registration", method: "client/registerCapability", params: {
    registrations: [{ id: "spring-implementation", method: "textDocument/implementation" }],
  } });
  assert.equal(f.coordinator.observeZedMessage(request), true);
  await f.coordinator.handleSpringMessage({ id: "unregistration", method: "client/unregisterCapability", params: {
    unregisterations: [{ id: "spring-implementation", method: "textDocument/implementation" }],
  } });
  assert.equal(f.coordinator.observeZedMessage(request), false);
  assert.deepEqual(f.spring, []);
});

const definitionRequest = (uri, position = { line: 5, character: 10 }) => ({
  id: 25, method: "textDocument/definition", params: { textDocument: { uri }, position },
});

test("Ctrl-click definition links underline the Feign name and target the controller name", async (t) => {
  const f = fixture(t);
  const target = f.file("payments/src/PaymentController.java", controller("/v1/payments"));
  f.coordinator.observeZedMessage({ id: 1, method: "initialize", params: {
    capabilities: { textDocument: { definition: { linkSupport: true } } },
  } });
  assert.equal(f.coordinator.observeZedMessage(definitionRequest(f.src)), false);
  await f.returnSymbols([symbol(target, "/internal/v1/payments/{paymentId}")]);
  const range = { start: { line: 4, character: 9 }, end: { line: 4, character: 12 } };
  assert.deepEqual(f.zed, [{ jsonrpc: "2.0", id: 25, result: [{
    originSelectionRange: { start: { line: 5, character: 9 }, end: { line: 5, character: 13 } },
    targetUri: target, targetRange: range, targetSelectionRange: range,
  }] }]);
});

test("Ctrl-click on a config key still opens the config, and clicking a Java parameter stays with Java", (t) => {
  const f = fixture(t);
  const entry = f.file("config-repo/orders-dev.properties", "client.route=/v1/payments\n");
  const line = FEIGN.split("\n")[4];
  assert.equal(f.coordinator.observeZedMessage(definitionRequest(f.src, { line: 4, character: line.indexOf("client.route") })), false);
  assert.deepEqual(f.zed[0].result, [{ uri: entry, range: {
    start: { line: 0, character: 0 }, end: { line: 0, character: 0 },
  } }]);
  assert.equal(f.coordinator.observeZedMessage(definitionRequest(f.src, { line: 5, character: 17 })), true);
  assert.deepEqual(f.spring, []);
});

test("Ctrl-hover returns no jump or popup when only a route-only match exists", async (t) => {
  const f = fixture(t);
  const target = f.file("other/src/Other.java", controller("/v1/payments"));
  assert.equal(f.coordinator.observeZedMessage(definitionRequest(f.src)), false);
  await f.returnSymbols([symbol(target, "/internal/v1/payments/{id}")]);
  assert.deepEqual(f.zed, [{ jsonrpc: "2.0", id: 25, result: null }]);
});

const gatewayRules = [{ origin: "https://gateway.example.test", externalPrefix: "/edge/payments",
  service: "payments", internalPrefix: "/app" }];

function configureGateway(f, rules = gatewayRules) {
  f.coordinator.observeZedMessage({ method: "workspace/didChangeConfiguration", params: {
    settings: { "zed-spring-tools": { configRepo: "config-repo", apiGatewayRoutes: rules } },
  } });
}

test("explicit gateway rewrite and Boot context path select the Payments controller over a duplicate", async (t) => {
  const f = fixture(t, FEIGN.replace('name = "payments"', 'name = "payments-gateway"')
    .replace('${client.url:http://localhost:8082}', 'https://gateway.example.test/edge/payments'));
  configureGateway(f);
  f.file("payments/application.properties", "spring.application.name=payments\nserver.servlet.context-path=/app\n");
  f.file("other/application.properties", "spring.application.name=other\nserver.servlet.context-path=/app\n");
  const correct = f.file("payments/src/PaymentController.java", controller("/v1/payments"));
  const duplicate = f.file("other/src/PaymentController.java", controller("/v1/payments"));
  assert.equal(f.coordinator.observeZedMessage(definitionRequest(f.src)), false);
  await f.returnSymbols([symbol(duplicate, "/internal/v1/payments/{id}"), symbol(correct, "/internal/v1/payments/{id}")]);
  assert.equal(f.zed.length, 1);
  assert.equal(f.zed[0].result?.length, 1);
  assert.equal(f.zed[0].result[0].uri, correct);
});

test("direct Feign URLs match a local profile context path even without a separate config checkout", async (t) => {
  const f = fixture(t, FEIGN.replace('${client.url:http://localhost:8082}', 'http://localhost:8082/shop')
    .replace('${client.route}', '/v1/payments'));
  f.coordinator.observeZedMessage({ method: "workspace/didChangeConfiguration", params: { settings: {} } });
  f.file("payments/application-dev.yml", "server:\n  servlet:\n    context-path: /shop\n");
  f.file("payments/application-uat.properties", "server.servlet.context-path=/uat-shop\n");
  const correct = f.file("payments/src/PaymentController.java", controller("/v1/payments"));
  assert.equal(f.coordinator.observeZedMessage(definitionRequest(f.src)), false);
  await f.returnSymbols([symbol(correct, "/internal/v1/payments/{id}")]);
  assert.equal(f.zed[0].result?.[0]?.uri, correct);
});

test("gateway prefix selection is longest-first and scoped to the exact origin", async (t) => {
  const f = fixture(t, FEIGN.replace('${client.url:http://localhost:8082}', 'https://gateway.example.test/edge/payments'));
  configureGateway(f, [
    { origin: 'https://gateway.example.test:8443', externalPrefix: '/edge/payments', service: 'other' },
    { origin: 'https://gateway.example.test', externalPrefix: '/edge', service: 'other' },
    ...gatewayRules,
  ]);
  f.file("config-repo/payments.properties", "spring.webflux.base-path=/app\n");
  const target = f.file("payments/src/PaymentController.java", controller("/v1/payments"));
  assert.equal(f.coordinator.observeZedMessage(definitionRequest(f.src)), false);
  await f.returnSymbols([symbol(target, "/internal/v1/payments/{id}")]);
  assert.equal(f.zed[0].result?.[0]?.uri, target);
});

test("gateway prefix matching is segment-aware; an unmatched gateway cannot use the unrewritten direct route", async (t) => {
  const f = fixture(t, FEIGN.replace('${client.url:http://localhost:8082}', 'https://gateway.example.test/edge/payments-old'));
  configureGateway(f);
  await f.exec();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.spring, []);
  assert.match(f.zed[0].params.message, /no apiGatewayRoutes prefix matches/);
});

test("an explicit gateway destination never falls back to a controller in the wrong service", async (t) => {
  const f = fixture(t, FEIGN.replace('${client.url:http://localhost:8082}', 'https://gateway.example.test/edge/payments'));
  configureGateway(f, [{ ...gatewayRules[0], service: 'not-in-worktree', internalPrefix: '/' }]);
  const decoy = f.file("payments/src/PaymentController.java", controller("/v1/payments"));
  await f.exec();
  await f.returnSymbols([symbol(decoy, "/internal/v1/payments/{id}")]);
  assert.deepEqual(f.zed.map(({ method }) => method), ["window/showMessage"]);
  assert.match(f.zed[0].params.message, /No indexed controller matched/);
});

test("invalid or duplicate gateway settings fail without querying the index or disclosing entered credentials", async (t) => {
  const f = fixture(t);
  for (const rules of [[...gatewayRules, { ...gatewayRules[0], origin: "https://gateway.example.test:443/" }],
    [{ ...gatewayRules[0], origin: "https://demo:secret@gateway.example.test" }]]) {
    configureGateway(f, rules);
    await f.exec();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(f.spring, []);
    assert.match(f.zed[0].params.message, /Invalid or duplicate apiGatewayRoutes/);
    assert.doesNotMatch(f.zed.shift().params.message, /secret/);
  }
});

test("gateway settings changes invalidate in-flight navigation", async (t) => {
  const f = fixture(t, FEIGN.replace('${client.url:http://localhost:8082}', 'https://gateway.example.test/edge/payments'));
  configureGateway(f, [{ ...gatewayRules[0], internalPrefix: '/' }]);
  const target = f.file("payments/src/PaymentController.java", controller("/v1/payments"));
  assert.equal(f.coordinator.observeZedMessage(definitionRequest(f.src)), false);
  configureGateway(f, [{ ...gatewayRules[0], service: 'other' }]);
  await f.returnSymbols([symbol(target, "/internal/v1/payments/{id}")]);
  assert.deepEqual(f.zed, [{ jsonrpc: "2.0", id: 25, result: null }]);
});

test("an explicit loopback URL selects the matching local port, not a contradictory Feign name", async (t) => {
  const f = fixture(t, FEIGN.replace('http://localhost:8082', 'http://localhost:8083'));
  f.file("payments/application.properties", "spring.application.name=payments\nserver.port=8082\n");
  f.file("inventory/application.properties", "spring.application.name=inventory\nserver.port=8083\n");
  const wrong = f.file("payments/src/Controller.java", controller("/v1/payments"));
  const right = f.file("inventory/src/Controller.java", controller("/v1/payments"));
  assert.equal(f.coordinator.observeZedMessage(definitionRequest(f.src)), false);
  await f.returnSymbols([symbol(wrong, "/internal/v1/payments/{id}"), symbol(right, "/internal/v1/payments/{id}")]);
  assert.deepEqual(f.zed[0].result?.map(({ uri }) => uri), [right]);
});

test("an unrelated module with unsupported YAML does not blank a confirmed gateway result", async (t) => {
  const f = fixture(t, FEIGN.replace('${client.url:http://localhost:8082}', 'https://gateway.example.test/edge/payments'));
  configureGateway(f, [{ ...gatewayRules[0], internalPrefix: '/' }]);
  f.file("other/application.yml", "spring: {application: {name: other}}\n");
  const other = f.file("other/src/Controller.java", controller("/v1/payments"));
  const right = f.file("payments/src/Controller.java", controller("/v1/payments"));
  assert.equal(f.coordinator.observeZedMessage(definitionRequest(f.src)), false);
  await f.returnSymbols([symbol(other, "/internal/v1/payments/{id}"), symbol(right, "/internal/v1/payments/{id}")]);
  assert.deepEqual(f.zed[0].result?.map(({ uri }) => uri), [right]);
});

test("unrelated indexed controllers do not consume the Feign source-file budget", async (t) => {
  const f = fixture(t, FEIGN.replace(', url = "${client.url:http://localhost:8082}"', ''));
  const right = f.file("payments/src/Controller.java", controller("/v1/payments"));
  const unrelated = Array.from({ length: 128 }, (_, i) => {
    const uri = f.file(`other/src/Controller${i}.java`, controller("/unrelated"));
    return symbol(uri, "/internal/unrelated/{id}");
  });
  assert.equal(f.coordinator.observeZedMessage(definitionRequest(f.src)), false);
  await f.returnSymbols([...unrelated, symbol(right, "/internal/v1/payments/{id}")]);
  assert.deepEqual(f.zed[0].result?.map(({ uri }) => uri), [right]);
});

test("an open Feign document keeps its unsaved navigation snapshot after dozens of tabs open", async (t) => {
  const f = fixture(t, FEIGN.replace(', url = "${client.url:http://localhost:8082}"', ''));
  for (let i = 0; i < 32; i++) {
    const uri = f.file(`orders/src/Open${i}.java`, `class Open${i} {}`);
    f.coordinator.observeZedMessage({ method: "textDocument/didOpen", params: {
      textDocument: { uri, languageId: "java", text: `class Open${i} {}`, version: 1 },
    } });
  }
  const at = { line: 5, character: 9 };
  f.coordinator.observeZedMessage({ method: "textDocument/didChange", params: {
    textDocument: { uri: f.src, version: 2 },
    contentChanges: [{ range: { start: at, end: { line: 5, character: 13 } }, text: "unsaved" }],
  } });
  const right = f.file("payments/src/Controller.java", controller("/v1/payments"));
  assert.equal(f.coordinator.observeZedMessage(definitionRequest(f.src, { line: 5, character: 14 })), false);
  await f.returnSymbols([symbol(right, "/internal/v1/payments/{id}")]);
  assert.deepEqual(f.zed[0].result?.map(({ uri }) => uri), [right]);
});

test("an explicit remote URL is not confirmed by a matching Feign name or by a local port", async (t) => {
  const f = fixture(t, FEIGN.replace('http://localhost:8082', 'http://payments.example.test:8082'));
  const candidate = f.file("payments/src/Controller.java", controller("/v1/payments"));
  assert.equal(f.coordinator.observeZedMessage(definitionRequest(f.src)), false);
  await f.returnSymbols([symbol(candidate, "/internal/v1/payments/{id}")]);
  assert.deepEqual(f.zed, [{ jsonrpc: "2.0", id: 25, result: null }]);
});

test("usable local ports must agree across saved config and be declared on the service side", async (t) => {
  const f = fixture(t);
  const candidate = f.file("payments/src/Controller.java", controller("/v1/payments"));
  f.file("payments/application-dev.properties", "server.port=8083\n");
  assert.equal(f.coordinator.observeZedMessage(definitionRequest(f.src)), false);
  await f.returnSymbols([symbol(candidate, "/internal/v1/payments/{id}")]);
  assert.deepEqual(f.zed.splice(0), [{ jsonrpc: "2.0", id: 25, result: null }]);
  f.file("payments/application-dev.properties", "# no service port\n");
  f.file("payments/application.properties", "spring.application.name=payments\n");
  f.file("config-repo/payments.properties", "server.port=8082\n");
  assert.equal(f.coordinator.observeZedMessage(definitionRequest(f.src)), false);
  await f.returnSymbols([symbol(candidate, "/internal/v1/payments/{id}")]);
  assert.deepEqual(f.zed, [{ jsonrpc: "2.0", id: 25, result: null }]);
});

test("two services with the same corroborated loopback port do not silently pick the Feign name", async (t) => {
  const f = fixture(t);
  f.file("inventory/application.properties", "spring.application.name=inventory\nserver.port=8082\n");
  const payments = f.file("payments/src/Controller.java", controller("/v1/payments"));
  const inventory = f.file("inventory/src/Controller.java", controller("/v1/payments"));
  assert.equal(f.coordinator.observeZedMessage(definitionRequest(f.src)), false);
  await f.returnSymbols([symbol(payments, "/internal/v1/payments/{id}"), symbol(inventory, "/internal/v1/payments/{id}")]);
  assert.deepEqual(f.zed[0].result?.map(({ uri }) => uri), [payments, inventory]);
});
