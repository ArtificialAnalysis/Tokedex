import assert from "node:assert/strict";
import { test } from "vitest";
import {
  officialRfc,
  searchAnswerHash,
  searchEvidence,
  searchAnswerProof,
} from "../run/agent-search.ts";

const searchSources = (text: string | undefined) =>
  searchEvidence(text).searchSources;

const url = "https://example.test/guide";
const citation = { type: "url_citation", url };
const frames = (...values: unknown[]) =>
  values
    .map(
      (value) =>
        "data: " +
        (value === "[DONE]" ? value : JSON.stringify(value)) +
        "\r\n\r\n",
    )
    .join("");

test("Responses tracks completed searches and structured citations independently", () => {
  const call = {
    type: "web_search_call",
    status: "completed",
    action: { type: "search", query: "guide" },
  };
  const response = (...output: unknown[]) => ({ status: "completed", output });
  const text = (...annotations: unknown[]) => ({
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: url, annotations }],
  });
  const body = response(call, text(citation));
  const completed = (...output: unknown[]) =>
    searchEvidence(JSON.stringify(response(...output)), {}).searchFacts
      ?.searchForAnswer;
  assert.equal(completed(call, text()), true);
  assert.equal(completed(text(), call), true);
  assert.equal(completed(call, text(), text(citation)), false);
  assert.equal(
    completed(call, { type: "function_call" }, text(citation)),
    false,
  );
  assert.equal(
    completed({ ...call, action: { type: "open_page", url } }, text(citation)),
    false,
  );
  assert.equal(completed({ ...call, status: "failed" }, text(citation)), false);
  const expected = {
    searchAnswerHash: searchAnswerHash(url),
    searchSources: [url],
  };
  assert.deepEqual(searchEvidence(JSON.stringify(body)), expected);
  const stream = frames({ type: "response.completed", response: body });
  assert.deepEqual(searchEvidence(stream), expected);
  assert.deepEqual(searchSources(stream + frames({ type: "error" })), []);
  assert.deepEqual(
    searchSources(frames({ type: "response.output_item.done", item: call })),
    [],
  );
  for (const item of [
    response(call, text()),
    response(call, text(citation), text()),
    response(call, { ...text(citation), phase: "commentary" }),
    response(text(citation), call),
    response(text(citation)),
    response({ type: "function_call", name: "web_search" }, text(citation)),
    response({ ...call, action: { type: "open_page", url } }, text(citation)),
    response({ ...call, status: "failed" }, text(citation)),
    { ...body, status: "incomplete" },
  ])
    assert.deepEqual(searchSources(JSON.stringify(item)), []);
});

test("a resumed answer distinguishes a failed search attempt from no search", () => {
  const facts = (...calls: unknown[]) =>
    searchEvidence(
      frames({
        type: "response.completed",
        response: {
          status: "completed",
          output: [
            ...calls,
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "Answer" }],
            },
          ],
        },
      }),
      {},
    ).searchFacts;
  const failed = {
    type: "web_search_call",
    action: { type: "search", query: "private query" },
    status: "failed",
  };
  const attempt = facts(failed);
  assert.equal(attempt?.failedSearches, 1);
  assert.equal(attempt?.completedSearches, 0);
  assert.equal(attempt?.searchForAnswer, false);
  assert.doesNotMatch(JSON.stringify(attempt), /private query/);
  assert.equal(facts()?.failedSearches, 0);
  assert.equal(
    facts({ ...failed, action: { type: "open_page" } })?.failedSearches,
    0,
  );
});

test("late search metadata must identify a source actually cited on the final answer", () => {
  const call = (source: string) => ({
    type: "web_search_call",
    status: "completed",
    action: { type: "search", sources: [{ type: "url", url: source }] },
  });
  const message = {
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: url, annotations: [citation] }],
  };
  const read = (...output: unknown[]) =>
    searchSources(
      frames({
        type: "response.completed",
        response: { status: "completed", output },
      }),
    );
  assert.deepEqual(read(message, call(url)), [url]);
  assert.deepEqual(read(message, call(url + "/different")), []);
  assert.deepEqual(read(message, call(url + "?other=1")), []);
  assert.deepEqual(read(message, { ...call(url), status: "failed" }), []);
  assert.deepEqual(read(message, { type: "function_call" }, call(url)), []);
  assert.deepEqual(
    read(
      { ...message, content: [{ type: "output_text", text: url }] },
      call(url),
    ),
    [],
  );
  assert.deepEqual(read(message, { ...message, content: [] }, call(url)), []);
});

const use = {
  type: "server_tool_use",
  id: "search",
  name: "web_search",
  input: { query: "guide" },
};
const result = {
  type: "web_search_tool_result",
  tool_use_id: "search",
  content: [{ type: "web_search_result", url }],
};
const reference = { type: "web_search_result_location", url };
const text = { type: "text", text: "guide", citations: [reference] };

test("Messages requires server tool results matching the search call", () => {
  const answer = (...content: unknown[]) =>
    searchSources(
      JSON.stringify({ type: "message", role: "assistant", content }),
    );
  assert.deepEqual(answer(use, result, text), [url]);
  assert.deepEqual(
    searchEvidence(
      JSON.stringify({
        type: "message",
        role: "assistant",
        content: [{ type: "thinking", text: "hidden" }, use, result, text],
      }),
    ),
    { searchAnswerHash: searchAnswerHash("guide"), searchSources: [url] },
  );
  assert.deepEqual(answer(use, result), []);
  const next = { ...use, id: "second" };
  const failed = {
    ...result,
    tool_use_id: next.id,
    content: { type: "web_search_tool_result_error" },
  };
  const second = { ...result, tool_use_id: next.id };
  const uncited = { ...text, citations: [] };
  const completed = (...content: unknown[]) =>
    searchEvidence(
      JSON.stringify({ type: "message", role: "assistant", content }),
      {},
    ).searchFacts?.searchForAnswer;
  assert.equal(completed(use, result, uncited), true);
  assert.equal(completed(use, result, text, next, failed, uncited), false);
  assert.equal(completed(use, result, text, next, second), false);
  assert.equal(
    completed(use, { ...result, tool_use_id: "other" }, text),
    false,
  );
  assert.deepEqual(answer(use, result, text, next, failed, uncited), []);
  assert.deepEqual(answer(use, result, text, next, failed, text), []);
  assert.deepEqual(answer(use, result, text, next, second, uncited), []);
  assert.deepEqual(answer(use, result, text, next, second, text), [url]);
  assert.deepEqual(answer(use, { ...result, tool_use_id: "other" }, text), []);
  assert.deepEqual(
    answer(
      use,
      { ...result, content: { type: "web_search_tool_result_error" } },
      text,
    ),
    [],
  );
  assert.deepEqual(answer({ ...use, type: "tool_use" }, result, text), []);
  assert.deepEqual(
    answer({ ...use, input: { type: "open_page", url } }, result, text),
    [],
  );
});

test("Messages streaming verifies a successful search before a citation and terminal event", () => {
  const start = (index: number, content_block: unknown) => ({
    type: "content_block_start",
    index,
    content_block,
  });
  const delta = (index: number, delta: unknown) => ({
    type: "content_block_delta",
    index,
    delta,
  });
  const stop = (index: number) => ({ type: "content_block_stop", index });
  const stream = (input: unknown) =>
    frames(
      start(0, { ...use, input: {} }),
      delta(0, {
        type: "input_json_delta",
        partial_json: JSON.stringify(input),
      }),
      stop(0),
      start(1, result),
      stop(1),
      start(2, { ...text, text: "", citations: [] }),
      delta(2, { type: "text_delta", text: "gu" }),
      delta(2, { type: "text_delta", text: "ide" }),
      delta(2, { type: "citations_delta", citation: reference }),
      stop(2),
    );
  const end = frames({ type: "message_stop" });
  assert.deepEqual(searchEvidence(stream(use.input) + end), {
    searchAnswerHash: searchAnswerHash("guide"),
    searchSources: [url],
  });
  assert.deepEqual(
    searchSources(stream({ type: "find_in_page", url }) + end),
    [],
  );
  assert.deepEqual(searchSources(stream(use.input)), []);
});

test("Chat tracks a completed host operation and any citations on the same choice", () => {
  const urlCitation = { type: "url_citation", url_citation: { url } };
  const search = {
    type: "tool_use",
    tool_use: { name: "web_search", status: "completed" },
  };
  const answer = (message: unknown) =>
    JSON.stringify({ choices: [{ index: 0, message, finish_reason: "stop" }] });
  const expected = {
    searchAnswerHash: searchAnswerHash("guide"),
    searchSources: [url],
  };
  assert.deepEqual(
    searchEvidence(
      answer({ content: "guide", annotations: [search, urlCitation] }),
    ),
    expected,
  );
  assert.deepEqual(
    searchSources(
      answer({
        annotations: [urlCitation],
        tool_calls: [{ type: "function", function: { name: "web_search" } }],
      }),
    ),
    [],
  );
  assert.deepEqual(searchSources(answer({ annotations: [urlCitation] })), []);
  const completed = (...annotations: unknown[]) =>
    searchEvidence(answer({ content: "guide", annotations }), {}).searchFacts
      ?.searchForAnswer;
  assert.equal(completed(search), true);
  assert.equal(completed(urlCitation), false);
  const server_tool_calls = [
    {
      calls: [
        {
          type: "deepseek_web_search",
          status: "completed",
          action: { type: "search" },
        },
      ],
    },
  ];
  const stream = (index: number) =>
    frames(
      { choices: [{ index: 0, delta: { server_tool_calls, content: "gu" } }] },
      {
        choices: [
          {
            index,
            delta: { content: "ide", annotations: [urlCitation] },
            finish_reason: "stop",
          },
        ],
      },
    );
  assert.deepEqual(searchEvidence(stream(0) + frames("[DONE]")), expected);
  assert.deepEqual(searchSources(stream(0)), []);
  assert.deepEqual(searchSources(stream(1) + frames("[DONE]")), []);
});

test("proof retains only public, deduplicated citation locations", () => {
  const urls = [
    url,
    url + "?key=placeholder#anchor",
    "file:///tmp/example",
    "https://name:pass@example.test/",
    "https://",
    "javascript:void(0)",
  ];
  const citations = urls.map((url) => ({ ...reference, url }));
  const body = JSON.stringify({
    type: "message",
    role: "assistant",
    content: [use, result, { ...text, citations }],
  });
  assert.deepEqual(searchSources(body), [url]);
  for (const value of [
    undefined,
    "not JSON",
    "data: bad event\n\n",
    body.slice(0, -1),
  ])
    assert.deepEqual(searchSources(value), []);
});

test("the RFC Editor STD 97 page identifies RFC 9110 in text and annotations", () => {
  const standard = "https://www.rfc-editor.org/info/std97/";
  assert.equal(officialRfc(standard), true);
  for (const link of [
    standard,
    "[STD 97](" + standard + ")",
    "[[1]](" + standard + ")",
    "RFC 9110.[[1]](" + standard + ")[[2]](https://example.org/)",
  ]) {
    const proof = searchAnswerProof("HTTP Semantics " + link);
    assert.equal(proof.searchAnswer, true, link);
  }
  assert.equal(
    searchAnswerProof("HTTP Caching " + standard).searchAnswer,
    undefined,
  );
  for (const url of [
    standard + "draft",
    standard.replace("97", "98"),
    standard.replace("97", "970"),
    standard.replace("info/", "rfc/"),
    standard.replace(".org", ".org.example.net"),
    "https://www.rfc-editor.org/info/?next=/info/std97/",
    "https://example.org/redirect?next=" + standard,
  ])
    assert.equal(searchAnswerProof("HTTP Semantics " + url).hasUrl, false, url);
});

test("the RFC link can be adjacent to footnotes or other Markdown links", () => {
  const document = "https://www.rfc-editor.org/rfc/rfc9110";
  const link = "[RFC 9110](" + document + ")";
  const other = "[mirror](https://example.org/)";
  for (const citation of [
    link + "[1]",
    document + "[1][2].",
    document + "[^1]",
    "[source](<" + document + '> "RFC 9110")',
    link + other,
    other + link,
    link + "[1](https://example.org/)",
  ])
    assert.equal(
      searchAnswerProof("HTTP Semantics " + citation).searchAnswer,
      true,
      citation,
    );

  for (const spoof of [
    "[" + document + "](https://example.org/)[1]",
    "[RFC 9110](https://example.org/?url=" + document + ")[1]",
    '[other](https://example.org/ "' + document + '")',
    "[other](" + document + "[1])",
    document.slice(0, -2) + "`hidden`10",
    "https://example.org/?url=" + document + "[1]",
    document + "[1]-draft",
    document + ".exe[1]",
    "`const url = " + document + ";`",
    '```json\n{"url": "' + document + '"}\n```',
  ])
    assert.equal(
      searchAnswerProof("HTTP Semantics " + spoof).hasUrl,
      false,
      spoof,
    );
});

test("only visible answers with the exact RFC title and an official document link qualify", () => {
  const document = "https://www.rfc-editor.org/rfc/rfc9110";
  for (const citation of [
    "“" + document + "”.",
    "‘" + document + ".html#section-1’,",
    "«" + document + "»…",
    "Source:" + document,
    "—" + document,
    "**[RFC 9110](<" + document + ">)**.",
    "__" + document + "__",
    "（" + document + "）。",
  ])
    assert.equal(
      searchAnswerProof("HTTP Semantics " + citation).searchAnswer,
      true,
      citation,
    );
  for (const link of [
    "https://rfc-editor.org/rfc/rfc9110",
    "https://www.rfc-editor.org/rfc/rfc9110.html#section-1",
    "https://www.rfc-editor.org/info/rfc9110/",
    "https://www.rfc-editor.org/rfc/rfc9110.txt",
  ])
    assert.equal(
      searchAnswerProof("**HTTP Semantics** ([RFC 9110](" + link + ")).")
        .searchAnswer,
      true,
    );
  for (const link of [
    "https://www.rfc-editor.org/rfc/rfc9110-draft",
    "https://www.rfc-editor.org/rfc/rfc9110_",
    "[" + document + "](https://other.test/)",
    "https://other.test/?next=(" + document + ")",
    "https://other.test/?next=“" + document + "”",
    "data:" + document,
    "“" + document + ".html.exe”",
    "https://www.rfc-editor.org.example.org/rfc/rfc9110",
    "[x](http://other.test/?next=https://www.rfc-editor.org/rfc/rfc9110)",
    "see=https://www.rfc-editor.org/rfc/rfc9110",
    "https://www.rfc-editor.org/rfc/rfc9110.html.example.org",
    "https://www.rfc-editor.org/rfc/rfc91100",
    "https://other.test/?next=https://www.rfc-editor.org/rfc/rfc9110",
    "https://www.rfc-editor.org@other.test/rfc/rfc9110",
  ])
    assert.equal(
      searchAnswerProof("HTTP Semantics " + link).searchAnswer,
      undefined,
    );
  assert.equal(
    searchAnswerProof(
      "<think>HTTP Semantics https://www.rfc-editor.org/info/rfc9110</think> Retrieving",
    ).hasTitle,
    false,
  );
});

test("Messages tool calls need complete input and a matching block stop", () => {
  const start = {
    type: "content_block_start",
    index: 0,
    content_block: { type: "tool_use", id: "call", name: "Bash", input: {} },
  };
  const delta = (index: number, partial_json: string) => ({
    type: "content_block_delta",
    index,
    delta: { type: "input_json_delta", partial_json },
  });
  const stop = { type: "content_block_stop", index: 0 };
  const calls = (...parts: unknown[]) =>
    searchEvidence(frames(start, ...parts, { type: "message_stop" }), {}).calls;
  assert.equal(calls(delta(0, "{"), delta(0, "}"), stop)?.keys.length, 1);
  assert.equal(calls(delta(0, "{")), undefined);
  assert.equal(calls(delta(0, "{"), stop), undefined);
  assert.equal(calls(delta(0, "{}")), undefined);
  assert.equal(calls(delta(0, "{}"), { ...stop, index: 1 }), undefined);
  assert.equal(calls(delta(1, "{}"), stop), undefined);
  assert.equal(calls(stop, delta(0, "{}")), undefined);
});

test("client tool calls are collected from complete streams without proving hosted search", () => {
  const cases = [
    frames(
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "sensitive",
                  type: "function",
                  function: { name: "Bash", arguments: "{" },
                },
              ],
            },
          },
        ],
      },
      {
        choices: [
          {
            index: 0,
            finish_reason: "tool_calls",
            delta: { tool_calls: [{ index: 0, function: { arguments: "}" } }] },
          },
        ],
      },
      "[DONE]",
    ),
    frames(
      {
        type: "content_block_start",
        index: 0,
        content_block: {
          type: "tool_use",
          id: "sensitive",
          name: "Bash",
          input: {},
        },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: "{}" },
      },
      { type: "content_block_stop", index: 0 },
      { type: "message_stop" },
    ),
    frames({
      type: "response.completed",
      response: {
        status: "completed",
        output: [
          {
            type: "function_call",
            call_id: "sensitive",
            name: "shell",
            arguments: "{}",
          },
        ],
      },
    }),
  ];
  for (const wire of cases) {
    const evidence = searchEvidence(wire, {});
    assert.equal(evidence.calls?.keys.length, 1);
    assert.equal(evidence.searchFacts?.completedSearches ?? 0, 0);
    assert.doesNotMatch(JSON.stringify(evidence), /sensitive/u);
    assert.equal(
      searchEvidence(wire + frames({ type: "error" }), {}).calls,
      undefined,
    );
  }
});
