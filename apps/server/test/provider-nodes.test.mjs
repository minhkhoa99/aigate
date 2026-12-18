// Contract: docs/contracts/custom-providers.md — custom OpenAI-compatible providers, their connection, and /v1.
import { test } from "node:test";
import assert from "node:assert/strict";
import { withTempDb } from "./helpers.mjs";
import { DatabaseSync } from "node:sqlite";
import { chunk, completion, fakeUpstream, frames, hello, json, ready, sse } from "./lane-helpers.mjs";

const body = { name: "Local LLM", prefix: "local", baseUrl: "https://llm.example.com/v1/" };

test("create stores the fields as 9router does; bad fields name the problem", () =>
  withTempDb(async (file) => {
    const { app, call, dash } = await ready(file, fakeUpstream());
    const create = (payload) => dash({ method: "POST", url: "/api/provider-nodes", body: payload });
    assert.equal((await call({ method: "POST", url: "/api/provider-nodes", body })).statusCode, 401, "behind the dashboard session");
    const res = await create({ ...body, name: "  Local LLM ", prefix: " local " });
    assert.equal(res.statusCode, 201);
    assert.equal(res.headers["cache-control"], "no-store");
    const node = res.json();
    assert.match(node.id, /^openai-compatible-chat-[0-9a-f]{12}$/, "9router ids embed the apiType");
    assert.deepEqual([node.name, node.prefix, node.baseUrl], ["Local LLM", "local", "https://llm.example.com/v1/"], "trimmed, otherwise as given");
    assert.deepEqual(Object.keys(node).sort(), ["alwaysStream", "apiType", "baseUrl", "createdAt", "customHeaders", "id", "name", "prefix", "retryStreamErrors", "thinking", "thinkingLevels", "type", "updatedAt"]);
    assert.deepEqual([node.thinking, node.thinkingLevels], ["auto", ["none", "minimal", "low", "medium", "high", "xhigh"]], "auto unless asked; the OpenAI family's levels");
    assert.deepEqual([node.customHeaders, node.retryStreamErrors, node.alwaysStream], [[], false, false], "no headers, no retry and no forced stream unless asked");
    assert.equal(node.apiType, "chat", "chat when apiType is left out");
    assert.equal(node.type, "openai-compatible", "the default type");
    const defaulted = await create({ name: "No URL", prefix: "nourl" });
    assert.deepEqual([defaulted.statusCode, defaulted.json().baseUrl], [201, "https://api.openai.com/v1"], "the 9router default base URL");
    // Stored even though /v1 can never reach them (connection.provider-node-create-list).
    for (const prefix of ["openai", "a/b", "local"]) assert.equal((await create({ ...body, prefix })).statusCode, 201, prefix);
    for (const [payload, pattern] of [
      [{ name: "x" }, /prefix is required/],
      [{ ...body, prefix: " " }, /prefix must be/],
      [{ ...body, baseUrl: "http://llm.example.com/v1" }, /https/],
      [{ ...body, baseUrl: "https://user:pw@llm.example.com" }, /username or password/],
      [{ ...body, baseUrl: "https://llm.example.com/v1?key=1" }, /query or fragment/],
      [{ ...body, baseUrl: "not a url" }, /baseUrl/],
      [{ ...body, type: "custom-embedding" }, /type must be openai-compatible or anthropic-compatible/],
      [{ ...body, apiType: "completions" }, /apiType must be chat or responses/],
      [{ ...body, type: "anthropic-compatible", apiType: "chat" }, /apiType applies only to OpenAI-compatible providers/],
      [{ ...body, extra: 1 }, /extra is not a field/],
      [{ ...body, name: "" }, /name must be/],
    ]) {
      const bad = await create(payload);
      assert.deepEqual([bad.statusCode, bad.json().code], [400, "INVALID_REQUEST"], JSON.stringify(payload));
      assert.match(bad.json().message, pattern);
    }
    assert.equal((await create({ ...body, prefix: "ollama-box", baseUrl: "http://127.0.0.1:11434/v1" })).statusCode, 201, "http to this machine");
    const list = (await dash({ url: "/api/provider-nodes" })).json();
    assert.deepEqual(list.map((n) => n.prefix), ["local", "nourl", "openai", "a/b", "local", "ollama-box"], "oldest first");
    await app.close();
  }));

test("at most 100 custom providers", () =>
  withTempDb(async (file) => {
    const { app, dash } = await ready(file, fakeUpstream());
    for (let i = 0; i < 100; i++) {
      assert.equal((await dash({ method: "POST", url: "/api/provider-nodes", body: { ...body, prefix: `n${i}` } })).statusCode, 201);
    }
    const over = await dash({ method: "POST", url: "/api/provider-nodes", body: { ...body, prefix: "n100" } });
    assert.deepEqual([over.statusCode, over.json().code], [409, "NODE_LIMIT"]);
    await app.close();
  }));

test("update changes name, prefix, base URL with the same rules; unknown ids are 404", () =>
  withTempDb(async (file) => {
    const { app, dash } = await ready(file, fakeUpstream());
    const a = (await dash({ method: "POST", url: "/api/provider-nodes", body })).json();
    const patch = (id, payload) => dash({ method: "PATCH", url: `/api/provider-nodes/${id}`, body: payload });
    const renamed = await patch(a.id, { name: "Renamed", baseUrl: "https://new.example.com/api" });
    assert.equal(renamed.statusCode, 200);
    assert.deepEqual([renamed.json().name, renamed.json().baseUrl, renamed.json().prefix], ["Renamed", "https://new.example.com/api", "local"]);
    assert.equal((await patch(a.id, { prefix: "openai" })).statusCode, 200, "a reserved prefix is stored, as in 9router");
    assert.equal((await patch(a.id, { baseUrl: "ftp://x" })).json().code, "INVALID_REQUEST");
    assert.equal((await patch(a.id, {})).json().code, "INVALID_REQUEST");
    const missing = await patch("nope", { name: "x" });
    assert.deepEqual([missing.statusCode, missing.json().code], [404, "NOT_FOUND"]);
    await app.close();
  }));

test("a custom provider gets a connection, is tested at its own URL, and serves <prefix>/<model> on /v1", () =>
  withTempDb(async (file) => {
    const upstream = fakeUpstream(json(200, { data: [{ id: "llama-3" }] }), json(200, completion));
    const { app, call, key, dash, chat } = await ready(file, upstream);
    const node = (await dash({ method: "POST", url: "/api/provider-nodes", body })).json();
    const before = await chat({ ...hello, model: "local/llama-3" });
    assert.deepEqual([before.statusCode, before.json().error.code], [404, "no_active_connection"]);
    assert.match(before.json().error.message, /Local LLM/);
    const created = await dash({ method: "POST", url: "/api/connections", body: { provider: node.id, apiKey: "sk-local-key-1234" } });
    assert.equal(created.statusCode, 201);
    assert.equal(created.json().providerName, "Local LLM");
    assert.equal((await dash({ url: "/api/connections" })).json().find((c) => c.provider === node.id).providerName, "Local LLM");
    const tested = (await dash({ method: "POST", url: `/api/connections/${created.json().id}/test` })).json();
    assert.equal(tested.testStatus, "active");
    assert.equal(upstream.calls[0].request.url, "https://llm.example.com/v1/models", "one trailing slash dropped");
    const res = await chat({ ...hello, model: "local/llama-3" });
    assert.equal(res.statusCode, 200);
    assert.equal(upstream.calls[1].request.url, "https://llm.example.com/v1/chat/completions");
    assert.equal(upstream.calls[1].request.headers.authorization, "Bearer sk-local-key-1234");
    assert.equal(JSON.parse(upstream.calls[1].request.body).model, "llama-3");
    // A custom provider declares no models, so it never serves a bare id and /v1/models does not list it.
    assert.equal((await chat({ ...hello, model: "llama-3" })).json().error.code, "model_not_found");
    const listed = (await call({ url: "/v1/models", headers: { authorization: `Bearer ${key}` } })).json().data;
    // Keyless providers (SP18 opencode) are always listed too; the custom provider never is.
    assert.ok(listed.some((m) => m.owned_by === "openai") && !listed.some((m) => m.owned_by === "local" || m.id.startsWith("local/")));
    await app.close();
  }));

test("custom Chat nodes keep the client's token-limit field; built-in OpenAI keeps its mapping", () =>
  withTempDb(async (file) => {
    const upstream = fakeUpstream(...Array.from({ length: 5 }, () => json(200, completion)));
    const { app, dash, chat } = await ready(file, upstream);
    const create = async (name, prefix, baseUrl) => (await dash({ method: "POST", url: "/api/provider-nodes", body: { name, prefix, baseUrl } })).json();
    const radox = await create("Radox AI", "radox", "https://radoxai.com/v1");
    const generic = await create("Generic", "generic", "https://other.example/v1");
    for (const node of [radox, generic]) {
      assert.equal((await dash({ method: "POST", url: "/api/connections", body: { provider: node.id, apiKey: "sk-node-key-1234" } })).statusCode, 201);
    }
    assert.equal((await chat({ ...hello, model: "radox/claude-fable-5.1", max_tokens: 128 })).statusCode, 200);
    assert.equal((await chat({ ...hello, model: "generic/claude-fable-5.1", max_tokens: 128 })).statusCode, 200);
    assert.equal((await chat({ ...hello, model: "radox/claude-fable-5.1", max_completion_tokens: 128 })).statusCode, 200);
    assert.equal((await chat({ ...hello, model: "radox/claude-fable-5.1" })).statusCode, 200);
    assert.equal((await chat({ ...hello, model: "openai/gpt-4.1", max_tokens: 128 })).statusCode, 200);
    const sent = upstream.calls.map((call) => JSON.parse(call.request.body));
    assert.deepEqual([sent[0].max_tokens, sent[0].max_completion_tokens], [128, undefined]);
    assert.deepEqual([sent[1].max_tokens, sent[1].max_completion_tokens], [128, undefined]);
    assert.deepEqual([sent[2].max_tokens, sent[2].max_completion_tokens], [undefined, 128]);
    assert.deepEqual([sent[3].max_tokens, sent[3].max_completion_tokens], [undefined, undefined]);
    assert.deepEqual([sent[4].max_tokens, sent[4].max_completion_tokens], [undefined, 128]);
    await app.close();
  }));

test("a custom provider pointed back at AIGate reports the endpoint, not a bad provider key", () =>
  withTempDb(async (file) => {
    const upstream = fakeUpstream(json(401, { error: {
      code: "invalid_api_key", message: "The API key is not valid or was disabled. Check it in AIGate: Gateway → Endpoint & Keys.",
    } }));
    const { app, dash } = await ready(file, upstream);
    const node = (await dash({ method: "POST", url: "/api/provider-nodes", body: { name: "vycel", prefix: "vycel", baseUrl: "http://127.0.0.1:5173/v1" } })).json();
    const connection = (await dash({ method: "POST", url: "/api/connections", body: { provider: node.id, apiKey: "sk-custom-test-key" } })).json();
    const tested = (await dash({ method: "POST", url: `/api/connections/${connection.id}/test` })).json();
    assert.equal(upstream.calls[0].request.url, "http://127.0.0.1:5173/v1/models");
    assert.deepEqual([tested.testStatus, tested.lastErrorCode], ["unreachable", "INVALID_REQUEST"]);
    assert.match(tested.lastError, /points back to AIGate.*Base URL/);
    await app.close();
  }));

test("9router routing quirks: built-in prefixes win, the oldest duplicate wins, a pasted endpoint doubles the path", () =>
  withTempDb(async (file) => {
    const upstream = fakeUpstream(json(200, completion), json(200, completion), json(200, completion));
    const { app, dash, chat } = await ready(file, upstream);
    const create = async (payload) => (await dash({ method: "POST", url: "/api/provider-nodes", body: payload })).json();
    const connect = (node) => dash({ method: "POST", url: "/api/connections", body: { provider: node.id, apiKey: "sk-node-key-1234" } });
    await connect(await create({ ...body, name: "Shadow", prefix: "openai" }));
    await connect(await create({ ...body, name: "First", baseUrl: "https://first.example.com/v1" }));
    await connect(await create({ ...body, name: "Second", baseUrl: "https://second.example.com/v1" }));
    await connect(await create({ ...body, name: "Pasted", prefix: "pasted", baseUrl: "https://p.example.com/v1/chat/completions" }));
    assert.equal((await chat({ ...hello, model: "openai/gpt-4.1" })).statusCode, 200);
    assert.equal(upstream.calls[0].request.url, "https://api.openai.com/v1/chat/completions", "the built-in provider, not the node");
    assert.equal((await chat({ ...hello, model: "local/llama-3" })).statusCode, 200);
    assert.equal(upstream.calls[1].request.url, "https://first.example.com/v1/chat/completions", "the oldest node with the prefix");
    assert.equal((await chat({ ...hello, model: "pasted/llama-3" })).statusCode, 200);
    assert.equal(upstream.calls[2].request.url, "https://p.example.com/v1/chat/completions/chat/completions", "kept as 9router builds it");
    await app.close();
  }));

// ---- SP14b: Anthropic-compatible custom providers (connection.anthropic-compatible-node) ----

const claudeReply = { id: "msg_node", type: "message", model: "claude-sonnet-4-5", stop_reason: "end_turn", content: [{ type: "text", text: "From the node" }], usage: { input_tokens: 5, output_tokens: 3 } };

test("an Anthropic-compatible provider: its id, the default base, a pasted /messages removed, and a fixed type", () =>
  withTempDb(async (file) => {
    const { app, dash } = await ready(file, fakeUpstream());
    const create = async (payload) => (await dash({ method: "POST", url: "/api/provider-nodes", body: { type: "anthropic-compatible", ...payload } })).json();
    const plain = await create({ name: "Claude", prefix: "cl" });
    assert.match(plain.id, /^anthropic-compatible-[0-9a-f]{12}$/);
    assert.deepEqual([plain.type, plain.baseUrl, plain.apiType], ["anthropic-compatible", "https://api.anthropic.com/v1", null], "the 9router default; no apiType");
    const pasted = await create({ name: "Gateway", prefix: "gw", baseUrl: " https://gw.example/anthropic/v1/messages/ " });
    assert.equal(pasted.baseUrl, "https://gw.example/anthropic/v1", "one trailing / and then /messages removed");
    const patch = (id, payload) => dash({ method: "PATCH", url: `/api/provider-nodes/${id}`, body: payload });
    assert.equal((await patch(pasted.id, { baseUrl: "https://gw2.example/v1/messages" })).json().baseUrl, "https://gw2.example/v1", "the same rule on update");
    const changed = await patch(pasted.id, { type: "openai-compatible" });
    assert.deepEqual([changed.statusCode, changed.json().code], [400, "INVALID_REQUEST"]);
    assert.match(changed.json().message, /type cannot be changed/);
    assert.equal((await patch("nope", { type: "x" })).statusCode, 404, "an unknown id is 404 before the body is read");
    const openai = (await dash({ method: "POST", url: "/api/provider-nodes", body: { name: "O", prefix: "o", baseUrl: "https://o.example/v1/messages" } })).json();
    assert.equal(openai.baseUrl, "https://o.example/v1/messages", "an OpenAI-compatible provider keeps its URL as given");
    assert.equal((await patch(openai.id, { baseUrl: "https://o.example/v1/messages/" })).json().baseUrl, "https://o.example/v1/messages/");
    await app.close();
  }));

test("an Anthropic-compatible provider is tested and served as 9router does, and OpenAI-compatible prefixes win", () =>
  withTempDb(async (file) => {
    const upstream = fakeUpstream(json(404, { error: { message: "no route" } }), json(200, claudeReply), json(200, completion));
    const { app, dash, chat } = await ready(file, upstream);
    const create = async (payload) => (await dash({ method: "POST", url: "/api/provider-nodes", body: payload })).json();
    const node = await create({ type: "anthropic-compatible", name: "Gateway", prefix: "gate", baseUrl: "https://gw.example/anthropic/v1" });
    const connection = (await dash({ method: "POST", url: "/api/connections", body: { provider: node.id, apiKey: "sk-node-key-5678" } })).json();
    const tested = (await dash({ method: "POST", url: `/api/connections/${connection.id}/test` })).json();
    assert.equal(tested.testStatus, "active", "404 counts as a valid key in 9router");
    assert.equal(upstream.calls[0].request.url, "https://gw.example/anthropic/v1/v1/messages");
    const res = await chat({ ...hello, model: "gate/claude-sonnet-4-5" });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().choices[0].message.content, "From the node");
    const sent = upstream.calls[1].request;
    assert.equal(sent.url, "https://gw.example/anthropic/v1/messages");
    assert.equal(sent.headers["x-api-key"], "sk-node-key-5678");
    assert.equal(sent.headers.authorization, "Bearer sk-node-key-5678", "a third-party host gets Bearer too");
    assert.match(sent.headers["anthropic-beta"], /^oauth-2025-04-20,.*effort-2025-11-24$/);
    assert.equal(JSON.parse(sent.body).model, "claude-sonnet-4-5");
    // A newer OpenAI-compatible provider with the same prefix wins over the older Anthropic one.
    const newer = await create({ name: "Newer", prefix: "gate", baseUrl: "https://newer.example/v1" });
    await dash({ method: "POST", url: "/api/connections", body: { provider: newer.id, apiKey: "sk-node-key-9999" } });
    assert.equal((await chat({ ...hello, model: "gate/llama" })).statusCode, 200);
    assert.equal(upstream.calls[2].request.url, "https://newer.example/v1/chat/completions");
    await app.close();
  }));

// ---- SP14c: OpenAI-compatible nodes with apiType responses (connection.provider-node-api-type) ----

test("apiType responses sends /v1 to <base>/responses through the Responses adapter, and can be switched back", () =>
  withTempDb(async (file) => {
    const answer = { id: "resp_n", object: "response", model: "m1", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "From responses" }] }], usage: { input_tokens: 3, output_tokens: 2 } };
    const upstream = fakeUpstream(json(200, answer), json(200, completion));
    const { app, dash, chat } = await ready(file, upstream);
    const node = (await dash({ method: "POST", url: "/api/provider-nodes", body: { ...body, prefix: "resp", apiType: "responses" } })).json();
    assert.match(node.id, /^openai-compatible-responses-[0-9a-f]{12}$/);
    assert.equal(node.apiType, "responses");
    await dash({ method: "POST", url: "/api/connections", body: { provider: node.id, apiKey: "sk-resp-key-1234" } });
    const res = await chat({ ...hello, model: "resp/m1" });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().choices[0].message.content, "From responses", "the non-streaming answer is read, not emptied");
    assert.equal(upstream.calls[0].request.url, "https://llm.example.com/v1/responses");
    const sent = JSON.parse(upstream.calls[0].request.body);
    assert.deepEqual([sent.model, sent.stream, sent.store, sent.input[0].content[0].text], ["m1", false, false, "hi"]);
    const switched = await dash({ method: "PATCH", url: `/api/provider-nodes/${node.id}`, body: { apiType: "chat" } });
    assert.deepEqual([switched.statusCode, switched.json().apiType, switched.json().id], [200, "chat", node.id], "the id is not renamed");
    assert.equal((await chat({ ...hello, model: "resp/m1" })).statusCode, 200);
    assert.equal(upstream.calls[1].request.url, "https://llm.example.com/v1/chat/completions", "the change applies at once");
    const bad = await dash({ method: "PATCH", url: `/api/provider-nodes/${node.id}`, body: { apiType: "nope" } });
    assert.deepEqual([bad.statusCode, bad.json().code], [400, "INVALID_REQUEST"]);
    await app.close();
  }));

test("deleting a custom provider deletes its connection; the prefix then routes nowhere", () =>
  withTempDb(async (file) => {
    const { app, dash, chat } = await ready(file, fakeUpstream());
    const node = (await dash({ method: "POST", url: "/api/provider-nodes", body })).json();
    await dash({ method: "POST", url: "/api/connections", body: { provider: node.id, apiKey: "sk-local-key-1234" } });
    assert.equal((await dash({ url: "/api/connections" })).json().length, 2, "OpenAI and the custom provider");
    assert.equal((await dash({ method: "DELETE", url: `/api/provider-nodes/${node.id}` })).statusCode, 204);
    assert.deepEqual((await dash({ url: "/api/connections" })).json().map((c) => c.provider), ["openai"]);
    assert.equal((await dash({ method: "DELETE", url: `/api/provider-nodes/${node.id}` })).statusCode, 404);
    assert.equal((await chat({ ...hello, model: "local/llama-3" })).json().error.code, "model_not_found");
    const orphan = await dash({ method: "POST", url: "/api/connections", body: { provider: node.id, apiKey: "sk-local-key-1234" } });
    assert.deepEqual([orphan.statusCode, orphan.json().code], [400, "PROVIDER_NOT_SUPPORTED"]);
    await app.close();
  }));

// ---- Custom headers and stream retries (AIGate options, docs/contracts/custom-providers.md) ----

test("custom headers are sealed, shown as a name and a hint, merged on update, and sent with every request; AIGate's own headers are refused", () =>
  withTempDb(async (file) => {
    const upstream = fakeUpstream(json(200, completion), json(200, completion), json(200, completion));
    const { app, dash, chat } = await ready(file, upstream);
    const create = (payload) => dash({ method: "POST", url: "/api/provider-nodes", body: { ...body, ...payload } });
    const res = await create({ customHeaders: [{ name: " X-Team ", value: " team-secret-1234 " }, { name: "x-short", value: "abc" }] });
    assert.equal(res.statusCode, 201);
    assert.deepEqual(res.json().customHeaders, [{ name: "x-team", hint: "••••1234" }, { name: "x-short", hint: "••••" }], "lower-case names, values trimmed and hidden");
    assert.equal(JSON.stringify((await dash({ url: "/api/provider-nodes" })).json()).includes("team-secret"), false, "no value in any view");
    const node = res.json();
    for (const [headers, pattern] of [
      [[{ name: "Authorization", value: "Bearer x" }], /authorization is set by AIGate/],
      [[{ name: "content-type", value: "text/plain" }], /content-type is set by AIGate/],
      [[{ name: "proxy-foo", value: "1" }], /proxy-foo is set by AIGate/],
      [[{ name: "x team", value: "1" }], /header name must be/],
      [[{ name: "x-a", value: "line\nbreak" }], /printable ASCII/],
      [[{ name: "x-a", value: "1" }, { name: "X-A", value: "2" }], /x-a appears twice/],
      [[{ name: "x-a" }], /x-a needs a value/],
      [Array.from({ length: 21 }, (_, i) => ({ name: `x-${i}`, value: "1" })), /at most 20/],
      ["x-a: 1", /list of/],
    ]) {
      const bad = await create({ prefix: "bad", customHeaders: headers });
      assert.deepEqual([bad.statusCode, bad.json().code], [400, "INVALID_REQUEST"], JSON.stringify(headers));
      assert.match(bad.json().message, pattern);
    }
    await dash({ method: "POST", url: "/api/connections", body: { provider: node.id, apiKey: "sk-local-key-1234" } });
    assert.equal((await chat({ ...hello, model: "local/llama-3" })).statusCode, 200);
    const first = upstream.calls[0].request.headers;
    assert.deepEqual([first["x-team"], first["x-short"], first.authorization, first["content-type"]], ["team-secret-1234", "abc", "Bearer sk-local-key-1234", "application/json"]);

    const patch = (payload) => dash({ method: "PATCH", url: `/api/provider-nodes/${node.id}`, body: payload });
    const merged = await patch({ customHeaders: [{ name: "x-team" }, { name: "x-new", value: "new-value-5678" }] });
    assert.deepEqual(merged.json().customHeaders, [{ name: "x-team", hint: "••••1234" }, { name: "x-new", hint: "••••5678" }], "a header without a value keeps it; one left out goes");
    const missing = await patch({ customHeaders: [{ name: "x-unknown" }] });
    assert.deepEqual([missing.statusCode, missing.json().code], [400, "INVALID_REQUEST"]);
    assert.match(missing.json().message, /x-unknown needs a value/);
    assert.equal((await chat({ ...hello, model: "local/llama-3" })).statusCode, 200);
    const second = upstream.calls[1].request.headers;
    assert.deepEqual([second["x-team"], second["x-new"], second["x-short"]], ["team-secret-1234", "new-value-5678", undefined]);
    assert.deepEqual((await patch({ customHeaders: [] })).json().customHeaders, [], "an empty list clears them");
    assert.equal((await chat({ ...hello, model: "local/llama-3" })).statusCode, 200);
    assert.equal(upstream.calls[2].request.headers["x-team"], undefined);
    await patch({ customHeaders: [{ name: "x-kept", value: "kept-secret-9999" }] });
    await app.close();
    const db = new DatabaseSync(file, { readOnly: true });
    const sealed = db.prepare("select custom_headers_sealed from provider_nodes where id = ?").get(node.id).custom_headers_sealed;
    db.close();
    assert.equal(typeof sealed, "string");
    assert.equal(sealed.includes("kept-secret"), false, "the values are sealed at rest");
  }));

test("retryStreamErrors is off by default; when on, a stream error before any content and a 429 are sent again, five times at most", () =>
  withTempDb(async (file) => {
    const failing = { error: { message: "Temporary service interruption. Retry the last turn.", type: "server_error" } };
    const answer = [chunk({ role: "assistant" }), chunk({ content: "Hi" }), chunk({}, { finish_reason: "stop" }), "[DONE]"];
    const upstream = fakeUpstream(
      sse([failing]),
      sse([failing]), sse([failing]), sse(answer),
      ...Array.from({ length: 6 }, () => sse([failing])),
      json(429, { error: { message: "slow down" } }), json(200, completion),
      json(429, { error: { message: "no credit", code: "insufficient_quota" } }),
      sse([chunk({ content: "partial" }), failing]),
    );
    // 2 s, 4 s, 8 s, 16 s, 30 s in production (opencode's policy); 1 ms, doubling, here.
    const { app, dash, chat } = await ready(file, upstream, { streamRetryDelayMs: 1 });
    const node = (await dash({ method: "POST", url: "/api/provider-nodes", body })).json();
    await dash({ method: "POST", url: "/api/connections", body: { provider: node.id, apiKey: "sk-local-key-1234" } });
    const stream = { ...hello, model: "local/llama-3", stream: true };
    const off = await chat(stream);
    assert.equal(off.statusCode, 502, "off: the stream error reaches the client at once");
    assert.equal(upstream.calls.length, 1);

    const on = await dash({ method: "PATCH", url: `/api/provider-nodes/${node.id}`, body: { retryStreamErrors: true } });
    assert.equal(on.json().retryStreamErrors, true);
    const retried = await chat(stream);
    assert.equal(retried.statusCode, 200);
    const received = frames(retried.body).filter((frame) => frame !== "[DONE]");
    assert.equal(received.filter((frame) => frame.choices?.[0]?.delta?.role === "assistant").length, 1, "one start, not one per attempt");
    assert.equal(received.map((frame) => frame.choices?.[0]?.delta?.content ?? "").join(""), "Hi");
    assert.equal(upstream.calls.length, 4, "two failures, then the answer");
    assert.equal((await chat(stream)).statusCode, 502, "six failures (five retries): the error reaches the client");
    assert.equal(upstream.calls.length, 10);
    assert.equal((await chat({ ...hello, model: "local/llama-3" })).statusCode, 200, "a 429 is retried for a non-streaming request too");
    assert.equal(upstream.calls.length, 12);
    assert.equal((await chat({ ...hello, model: "local/llama-3" })).json().error.code, "insufficient_quota", "a spent quota is not retried");
    assert.equal(upstream.calls.length, 13);
    const partial = await chat(stream);
    assert.equal(upstream.calls.length, 14, "an error after content is never retried");
    assert.match(partial.body, /partial/);
    assert.equal((await dash({ method: "PATCH", url: `/api/provider-nodes/${node.id}`, body: { retryStreamErrors: "yes" } })).json().code, "INVALID_REQUEST");
    await app.close();
  }));

test("alwaysStream is off by default; when on, every family streams upstream and a non-streaming client gets the collected answer", () =>
  withTempDb(async (file) => {
    const responsesEvents = [{ type: "response.output_text.delta", delta: "From " }, { type: "response.output_text.delta", delta: "responses" }, { type: "response.completed", response: { id: "resp_a", usage: { input_tokens: 3, output_tokens: 2 } } }];
    const anthropicEvents = [
      { type: "message_start", message: { id: "msg_a", model: "claude-x", usage: { input_tokens: 5, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "From the node" } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
      { type: "message_stop" },
    ];
    const upstream = fakeUpstream(
      json(200, completion),
      sse([chunk({ role: "assistant" }), chunk({ content: "Streamed" }), chunk({}, { finish_reason: "stop" }), "[DONE]"]),
      sse(responsesEvents),
      sse(anthropicEvents),
      json(200, completion),
    );
    const { app, dash, chat } = await ready(file, upstream);
    const create = async (payload) => (await dash({ method: "POST", url: "/api/provider-nodes", body: payload })).json();
    const chatNode = await create(body);
    await dash({ method: "POST", url: "/api/connections", body: { provider: chatNode.id, apiKey: "sk-local-key-1234" } });
    assert.equal((await chat({ ...hello, model: "local/llama-3" })).json().choices[0].message.content, "Hello!");
    assert.equal(JSON.parse(upstream.calls[0].request.body).stream, false, "off: the client's choice is sent");

    const on = await dash({ method: "PATCH", url: `/api/provider-nodes/${chatNode.id}`, body: { alwaysStream: true } });
    assert.deepEqual([on.statusCode, on.json().alwaysStream], [200, true]);
    const collapsed = await chat({ ...hello, model: "local/llama-3" });
    assert.deepEqual([collapsed.statusCode, collapsed.json().choices[0].message.content], [200, "Streamed"], "the stream is collected into one answer");
    assert.equal(JSON.parse(upstream.calls[1].request.body).stream, true);
    assert.equal(upstream.calls[1].request.headers.accept, "text/event-stream");

    const responsesNode = await create({ ...body, prefix: "resp", apiType: "responses", alwaysStream: true });
    assert.equal(responsesNode.alwaysStream, true, "set on create");
    await dash({ method: "POST", url: "/api/connections", body: { provider: responsesNode.id, apiKey: "sk-resp-key-1234" } });
    assert.equal((await chat({ ...hello, model: "resp/m1" })).json().choices[0].message.content, "From responses");
    assert.deepEqual([upstream.calls[2].request.url, JSON.parse(upstream.calls[2].request.body).stream], ["https://llm.example.com/v1/responses", true]);

    const anthropicNode = await create({ type: "anthropic-compatible", name: "Gateway", prefix: "gate", baseUrl: "https://gw.example/v1", alwaysStream: true });
    await dash({ method: "POST", url: "/api/connections", body: { provider: anthropicNode.id, apiKey: "sk-node-key-5678" } });
    assert.equal((await chat({ ...hello, model: "gate/claude-x" })).json().choices[0].message.content, "From the node");
    assert.deepEqual([upstream.calls[3].request.url, JSON.parse(upstream.calls[3].request.body).stream], ["https://gw.example/v1/messages", true]);

    const off = await dash({ method: "PATCH", url: `/api/provider-nodes/${chatNode.id}`, body: { alwaysStream: false } });
    assert.equal(off.json().alwaysStream, false);
    await chat({ ...hello, model: "local/llama-3" });
    assert.equal(JSON.parse(upstream.calls[4].request.body).stream, false, "switched off at once");
    const bad = await dash({ method: "PATCH", url: `/api/provider-nodes/${chatNode.id}`, body: { alwaysStream: "yes" } });
    assert.deepEqual([bad.statusCode, bad.json().code, bad.json().message], [400, "INVALID_REQUEST", "alwaysStream must be true or false"]);
    await app.close();
  }));

// ---- A custom provider's thinking level (docs/contracts/provider-thinking.md) ----

test("a custom provider's thinking level goes to every model it serves, as its family's field", () =>
  withTempDb(async (file) => {
    const upstream = fakeUpstream(json(200, completion), json(200, completion), json(200, claudeReply));
    const { app, dash, chat } = await ready(file, upstream);
    const create = (payload) => dash({ method: "POST", url: "/api/provider-nodes", body: payload });
    const node = (await create({ ...body, thinking: "xhigh" })).json();
    assert.deepEqual([node.thinking, node.thinkingLevels], ["xhigh", ["none", "minimal", "low", "medium", "high", "xhigh"]]);
    const refused = await create({ ...body, prefix: "bad", thinking: "max" });
    assert.deepEqual([refused.statusCode, refused.json().code], [400, "INVALID_REQUEST"]);
    assert.match(refused.json().message, /thinking must be auto or one of none, minimal, low, medium, high, xhigh/);
    assert.match((await create({ ...body, prefix: "bad", thinking: 1 })).json().message, /thinking must be auto or a thinking level/);
    await dash({ method: "POST", url: "/api/connections", body: { provider: node.id, apiKey: "sk-local-key-1234" } });
    const first = await chat({ ...hello, model: "local/any-model" });
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(JSON.parse(upstream.calls[0].request.body).reasoning_effort, "xhigh", "a custom provider declares no models, so every model gets it");
    const cleared = await dash({ method: "PATCH", url: `/api/provider-nodes/${node.id}`, body: { thinking: "auto" } });
    assert.equal(cleared.json().thinking, "auto");
    await chat({ ...hello, model: "local/any-model" });
    assert.equal(JSON.parse(upstream.calls[1].request.body).reasoning_effort, undefined);

    const gateway = (await create({ type: "anthropic-compatible", name: "Gateway", prefix: "gate", baseUrl: "https://gw.example/v1", thinking: "max" })).json();
    assert.deepEqual([gateway.thinking, gateway.thinkingLevels], ["max", ["none", "low", "medium", "high", "xhigh", "max"]], "the Anthropic family's levels");
    await dash({ method: "POST", url: "/api/connections", body: { provider: gateway.id, apiKey: "sk-node-key-5678" } });
    assert.equal((await chat({ ...hello, model: "gate/claude-sonnet-4-5", max_tokens: 200000 })).statusCode, 200);
    assert.deepEqual(JSON.parse(upstream.calls[2].request.body).thinking, { type: "enabled", budget_tokens: 128000 }, "a Claude budget");
    assert.match((await dash({ method: "PATCH", url: `/api/provider-nodes/${gateway.id}`, body: { thinking: "minimal" } })).json().message, /one of none, low, medium, high, xhigh, max/);
    await app.close();
  }));
