// Contract: docs/contracts/custom-providers.md "Always stream" — a custom provider whose every upstream request streams.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ANTHROPIC_VERSION, createAdapter, EngineError } from "../dist/index.js";

const credential = { kind: "api-key", apiKey: "sk-always-stream-1234" };
const ctx = () => ({ signal: new AbortController().signal, requestId: "test" });
const encoder = new TextEncoder();
const stream = (text) => new ReadableStream({ start(controller) { controller.enqueue(encoder.encode(text)); controller.close(); } });
const sse = (events) => ({ status: 200, headers: { "content-type": "text/event-stream" }, body: stream(events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join("")) });
function fakeTransport(...answers) {
  const calls = [];
  return { calls, async send(request) { calls.push(request); const next = answers.shift(); if (!next) throw new Error("unexpected transport call"); return next; } };
}
const base = { name: "Node", modelsUrl: "https://node.example/v1/models", aliases: [], models: [], alwaysStream: true, auth: { kind: "api-key", header: "authorization", scheme: "bearer" } };
const chatNode = { ...base, id: "node-chat", protocol: "openai-compatible", chatUrl: "https://node.example/v1/chat/completions", headers: {}, quirks: ["preserveTokenLimitField"] };
const responsesNode = { ...base, id: "node-resp", protocol: "openai-responses", chatUrl: "https://node.example/v1/responses", headers: {} };
const anthropicNode = { ...base, id: "node-claude", protocol: "anthropic", chatUrl: "https://node.example/v1/messages", headers: { "anthropic-version": ANTHROPIC_VERSION }, auth: { kind: "api-key", header: "x-api-key", scheme: "raw" }, anthropicNode: { official: false } };
const hello = { model: "m1", stream: false, messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] };
const run = (provider, ...answers) => {
  const transport = fakeTransport(...answers);
  return { transport, result: createAdapter(provider, transport).execute(hello, credential, ctx()) };
};
const sent = (transport) => JSON.parse(transport.calls[0].body);
const unavailable = (pattern) => (error) => error instanceof EngineError && error.code === "PROVIDER_UNAVAILABLE" && pattern.test(error.message);
const chunk = (delta, extra = {}) => ({ id: "chatcmpl-a", model: "m1-up", choices: [{ index: 0, delta, ...extra }] });

test("Chat: the request streams; reasoning is kept, tool names are not doubled, a cut-off stream fails", async () => {
  const { transport, result } = run(chatNode, sse([
    chunk({ role: "assistant", reasoning_content: "think" }),
    chunk({ content: "Hi" }),
    chunk({ tool_calls: [{ index: 0, id: "call_1", function: { name: "lookup", arguments: "{\"q\"" } }] }),
    chunk({ tool_calls: [{ index: 0, function: { name: "lookup", arguments: ":1}" } }] }, { finish_reason: "tool_calls" }),
    "[DONE]",
  ]));
  const answer = await result;
  assert.deepEqual([sent(transport).stream, transport.calls[0].headers.accept], [true, "text/event-stream"]);
  assert.deepEqual(answer.content.map((part) => part.type), ["thinking", "text", "tool_call"], "reasoning stays beside the content");
  assert.equal(answer.content[2].name, "lookup", "a repeated name replaces, never concatenates");
  assert.equal(answer.content[2].arguments, "{\"q\":1}");
  assert.equal(answer.id, "chatcmpl-a");
  const cut = run(chatNode, sse([chunk({ role: "assistant" }), chunk({ content: "Hal" })]));
  await assert.rejects(cut.result, unavailable(/before it finished/), "no finish_reason, no [DONE]: a failure, not an answer");
});

test("Responses: the final event's response is read as a JSON answer; failed throws, incomplete and refusal are reported", async () => {
  const full = run(responsesNode, sse([
    { type: "response.output_text.delta", delta: "ignored when the final event has output" },
    { type: "response.completed", response: { id: "resp_1", model: "m1-up", status: "completed", usage: { input_tokens: 3, output_tokens: 2 },
      output: [{ type: "reasoning", summary: [{ text: "why" }] }, { type: "message", content: [{ type: "output_text", text: "Answer" }] }] } },
  ]));
  const answer = await full.result;
  assert.equal(sent(full.transport).stream, true);
  assert.deepEqual([answer.id, answer.model, answer.stopReason], ["resp_1", "m1-up", "end_turn"]);
  assert.deepEqual(answer.content, [{ type: "thinking", text: "why" }, { type: "text", text: "Answer" }]);
  assert.deepEqual(answer.usage, { inputTokens: 3, outputTokens: 2 });

  const rebuilt = await run(responsesNode, sse([
    { type: "response.output_item.done", item: { type: "function_call", call_id: "call_9", name: "lookup", arguments: "{}" } },
    { type: "response.completed", response: { id: "resp_2", usage: { input_tokens: 1, output_tokens: 1 } } },
  ])).result;
  assert.deepEqual([rebuilt.stopReason, rebuilt.content], ["tool_use", [{ type: "tool_call", id: "call_9", name: "lookup", arguments: "{}" }]], "output rebuilt from finished items");
  const deltas = await run(responsesNode, sse([{ type: "response.output_text.delta", delta: "Hel" }, { type: "response.output_text.delta", delta: "lo" }, { type: "response.completed", response: { id: "r" } }])).result;
  assert.deepEqual(deltas.content, [{ type: "text", text: "Hello" }], "or from the text deltas");

  const incomplete = await run(responsesNode, sse([{ type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [{ type: "message", content: [{ type: "output_text", text: "cut" }] }] } }])).result;
  assert.equal(incomplete.stopReason, "max_tokens");
  const refused = await run(responsesNode, sse([{ type: "response.completed", response: { status: "completed", output: [{ type: "message", content: [{ type: "refusal", refusal: "no" }] }] } }])).result;
  assert.deepEqual([refused.stopReason, refused.vendorExtensions], ["content_filter", { openai: { refusal: "no" } }]);

  await assert.rejects(run(responsesNode, sse([{ type: "response.failed", response: { error: { message: "rate limit" } } }])).result, unavailable(/failed response: rate limit/), "never an [Error] text answer");
  await assert.rejects(run(responsesNode, sse([{ type: "error", error: { message: "overloaded" } }])).result, (error) => error instanceof EngineError && error.details.partial === false && /overloaded/.test(error.message));
  await assert.rejects(run(responsesNode, sse([{ type: "response.output_text.delta", delta: "Hal" }])).result, unavailable(/before it finished/));
});

test("Anthropic: the message is rebuilt block by block; redacted thinking and each block's signature survive", async () => {
  const { transport, result } = run(anthropicNode, sse([
    { type: "message_start", message: { id: "msg_1", model: "claude-up", usage: { input_tokens: 5, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "first" } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-1" } },
    { type: "content_block_start", index: 1, content_block: { type: "redacted_thinking", data: "opaque" } },
    { type: "content_block_start", index: 2, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_delta", index: 2, delta: { type: "thinking_delta", thinking: "second" } },
    { type: "content_block_delta", index: 2, delta: { type: "signature_delta", signature: "sig-2" } },
    { type: "content_block_start", index: 3, content_block: { type: "tool_use", id: "toolu_1", name: "lookup", input: {} } },
    { type: "content_block_delta", index: 3, delta: { type: "input_json_delta", partial_json: "{\"q\":" } },
    { type: "content_block_delta", index: 3, delta: { type: "input_json_delta", partial_json: "1}" } },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } },
    { type: "message_stop" },
  ]));
  const answer = await result;
  assert.equal(sent(transport).stream, true);
  assert.deepEqual([answer.id, answer.model, answer.stopReason, answer.usage.outputTokens], ["msg_1", "claude-up", "tool_use", 9]);
  assert.deepEqual(answer.content, [
    { type: "thinking", text: "first", signature: "sig-1" },
    { type: "thinking", text: "opaque", redacted: true },
    { type: "thinking", text: "second", signature: "sig-2" },
    { type: "tool_call", id: "toolu_1", name: "lookup", arguments: "{\"q\":1}" },
  ]);
  const cut = run(anthropicNode, sse([{ type: "message_start", message: { id: "m" } }, { type: "content_block_start", index: 0, content_block: { type: "text", text: "Hal" } }]));
  await assert.rejects(cut.result, unavailable(/before it finished/));
  await assert.rejects(run(anthropicNode, sse([{ type: "error", error: { type: "overloaded_error", message: "busy" } }])).result, (error) => error instanceof EngineError && error.details.partial === false);
});

test("off: the client's choice is sent and the JSON answer is read", async () => {
  const transport = fakeTransport({ status: 200, headers: { "content-type": "application/json" }, body: stream(JSON.stringify({ id: "c", model: "m1", choices: [{ message: { content: "json" }, finish_reason: "stop" }] })) });
  const answer = await createAdapter({ ...chatNode, alwaysStream: undefined }, transport).execute(hello, credential, ctx());
  assert.deepEqual([JSON.parse(transport.calls[0].body).stream, answer.content], [false, [{ type: "text", text: "json" }]]);
});

test("with retryStreamErrors too, an error event before any content is retried for a non-streaming client", async () => {
  const transport = fakeTransport(
    sse([{ error: { message: "Temporary service interruption", type: "server_error" } }]),
    sse([chunk({ role: "assistant" }), chunk({ content: "Hi" }), chunk({}, { finish_reason: "stop" }), "[DONE]"]),
  );
  const answer = await createAdapter({ ...chatNode, retryStreamErrors: true, streamRetryDelayMs: 1 }, transport).execute(hello, credential, ctx());
  assert.deepEqual([transport.calls.length, answer.content], [2, [{ type: "text", text: "Hi" }]]);
});

test("Anthropic: an error after message_start but before any block is still before content", async () => {
  const late = run(anthropicNode, sse([{ type: "message_start", message: { id: "m" } }, { type: "error", error: { type: "overloaded_error", message: "busy" } }]));
  await assert.rejects(late.result, (error) => error instanceof EngineError && error.details.partial === false);
});
