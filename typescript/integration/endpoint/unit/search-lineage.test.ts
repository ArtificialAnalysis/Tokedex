import assert from "node:assert/strict";
import { test } from "vitest";
import {
  lineageDiagnostics,
  linkedSearch,
  searchLineage,
} from "../run/search-lineage.ts";
import type { TargetAnswer } from "../run/request-budget.ts";

const id = "private-client-call";
const query = "private query";
const answer = "private result";
const url = "https://www.rfc-editor.org/rfc/rfc9110";
const text = { type: "text", text: answer };
const source = { type: "web_search_result", title: "HTTP Semantics", url };
const sources = { type: "web_search_tool_result", content: [source] };
const use = { type: "tool_use", name: "WebSearch", id, input: { query } };
const result = {
  type: "tool_result",
  tool_use_id: id,
  content:
    'Web search results for query: "' +
    query +
    '"\n\nLinks: [{"title":"HTTP Semantics","url":"' +
    url +
    '"}]\n\n' +
    answer +
    "\n\n\nREMINDER: You MUST include the sources above in your response to the user using markdown hyperlinks.\n\n<system-reminder>more</system-reminder>",
};
const helper = "Perform a web search for the query: " + query;
const turn = (
  body: unknown,
  response: unknown,
  api = "messages",
): TargetAnswer => ({
  agentRequest: { api, tools: 1, automatic: true, search: "absent" },
  searchLineage: searchLineage(body, response),
  completed: true,
  terminal: "success",
  status: 200,
  customTools: false,
  route: { deployment: "fixture" },
  path: "/v1/" + api,
  disclosure: "present",
});
const original = turn({ tools: [{ name: "WebSearch" }] }, { content: [use] });
function child(prompt = helper, content: object[] = [sources, text]) {
  return turn(
    {
      messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
      tools: [{ type: "web_search_20250305", name: "web_search" }],
    },
    { content },
  );
}
function last(input: object = result, call: object = use) {
  return turn(
    {
      messages: [
        { role: "assistant", content: [call] },
        { role: "user", content: [input] },
      ],
    },
    { content: [text] },
  );
}
test("Messages links a specific WebSearch call, hosted query and exact returned tool result", () => {
  const hosted = child();
  const final = last();
  assert.equal(linkedSearch([original, hosted, final], final), hosted);
  assert.deepEqual(lineageDiagnostics(hosted.searchLineage), {
    clientSearchCalls: 0,
    secondarySearch: true,
    clientSearchResults: 0,
  });
  assert.doesNotMatch(
    JSON.stringify([original, hosted, final]),
    /private|rfc-editor/,
  );
  for (const wrong of [
    turn(
      {
        messages: [
          { role: "assistant", content: [use] },
          {
            role: "user",
            content: [result, { type: "text", text: "other task" }],
          },
        ],
      },
      { content: [text] },
    ),
    last({ ...result, tool_use_id: "another" }),
    last({ ...result, is_error: true }),
    last({ ...result, content: result.content.replace(answer, "invented") }),
    last({
      ...result,
      content: result.content.replace(
        answer,
        answer + "\n\nREMINDER: invented",
      ),
    }),
    last({ ...result, content: result.content.replace(query, "different") }),
    last({ ...result, type: "text" }),
    last(result, { ...use, name: "WebFetch" }),
    last(result, { ...use, input: { query: "different" } }),
    turn(
      { messages: [{ role: "user", content: [text] }] },
      { content: [text] },
    ),
  ])
    assert.equal(linkedSearch([original, hosted, wrong], wrong), undefined);
  for (const turns of [
    [hosted, final],
    [hosted, original, final],
    [original, child("different"), final],
    [original, child(helper, [sources, { ...text, text: "invented" }]), final],
    [original, hosted, final, last()],
  ]) {
    assert.equal(linkedSearch(turns, turns.at(-1)!), undefined);
  }
});
test("Claude Code returns each source list and the surrounding text in order", () => {
  const first = 'Links: [{"title":"HTTP Semantics","url":"' + url + '"}]';
  const second = 'Links: [{"title":"Other","url":"https://example.org/"}]';
  const other = {
    ...sources,
    content: [{ ...source, title: "Other", url: "https://example.org/" }],
  };
  for (const preamble of ["", "Looking it up"]) {
    for (const between of ["", "Checking another source"]) {
      const hosted = child(helper, [
        { type: "thinking", thinking: "private" },
        { ...text, text: preamble },
        sources,
        { ...text, text: between },
        other,
        text,
      ]);
      const check = (parts: string[]) => {
        const content = result.content.replace(
          first,
          parts.filter(Boolean).join("\n\n"),
        );
        const final = last({ ...result, content });
        return linkedSearch([original, hosted, final], final);
      };
      assert.equal(check([preamble, first, between, second]), hosted);
      assert.equal(check([preamble, second, between, first]), undefined);
      assert.equal(check([preamble, first, between, first]), undefined);
      assert.equal(check([preamble, first, "injected", second]), undefined);
      assert.equal(check([preamble, second]), undefined);
    }
  }
});
test("Responses requires the actual function output from the matching Grok Build secondary request", () => {
  const call = {
    type: "function_call",
    name: "WebSearch",
    arguments: JSON.stringify({ search_term: query }),
    call_id: id,
  };
  const search = turn(
    { tools: [{ type: "function", name: "WebSearch" }] },
    { output: [call] },
    "responses",
  );
  const hosted = turn(
    {
      tools: [{ type: "web_search_preview" }],
      input:
        "Search the web for the following query and return a concise answer with sources:\n" +
        query,
    },
    {
      output: [
        {
          type: "message",
          role: "assistant",
          phase: "commentary",
          content: [{ type: "output_text", text: "Looking it up" }],
        },
        {
          type: "web_search_call",
          status: "completed",
          action: { type: "search" },
        },
        {
          type: "message",
          role: "assistant",
          content: [
            { type: "output_text", text: "private" },
            { type: "output_text", text: "result" },
          ],
        },
      ],
    },
    "responses",
  );
  const wrapped = (value: string) => ({
    type: "function_call_output",
    call_id: id,
    output: "Title: Web search results\nContent: " + value + "\n---\n",
  });
  const out = wrapped("Looking it up\nprivate\nresult");
  const final = (parts: unknown[]) =>
    turn({ input: parts }, { output: [] }, "responses");
  const finish = final([call, out]);
  assert.equal(linkedSearch([search, hosted, finish], finish), hosted);
  for (const wrong of [
    final([out]),
    final([call, wrapped("privateresult")]),
    final([call, wrapped("private\nresult")]),
    final([call, wrapped("Looking it up\nresult\nprivate")]),
    final([call, { ...out, call_id: "another" }]),
    final([call, { ...out, output: out.output + answer }]),
    final([call, { ...out, status: "incomplete" }]),
    final([call, out, { role: "user", content: answer }]),
    final([{ ...call, arguments: "{" }, out]),
  ])
    assert.equal(linkedSearch([search, hosted, wrong], wrong), undefined);
});

test("an ordinary later tool turn must replay the verified search and the intervening call", () => {
  const follow = { type: "tool_use", name: "WebFetch", id: "follow" };
  const done = { type: "tool_result", tool_use_id: "follow", content: "page" };
  const exchange = [
    { role: "assistant", content: [use] },
    { role: "user", content: [result] },
  ];
  const continuation = (replay = follow, output = [done], prior = exchange) =>
    turn(
      {
        messages: [
          ...prior,
          { role: "assistant", content: [replay] },
          { role: "user", content: output },
        ],
      },
      { content: [text] },
    );
  const middle = turn({ messages: exchange }, { content: [follow] });
  const hosted = child();
  const final = continuation();
  const run = (mid: TargetAnswer, end: TargetAnswer) =>
    linkedSearch([original, hosted, mid, end], end);
  assert.equal(run(middle, final), hosted);
  assert.equal(run({ ...middle, completed: false }, final), undefined);
  assert.equal(
    run({ ...middle, route: { deployment: "other" } }, final),
    undefined,
  );
  assert.equal(
    run({ ...middle, searchLineage: last().searchLineage }, final),
    undefined,
  );
  assert.equal(
    run(middle, continuation({ ...follow, name: "Bash" })),
    undefined,
  );
  assert.equal(
    run(middle, continuation(follow, [{ ...done, tool_use_id: "wrong" }])),
    undefined,
  );
  assert.equal(run(middle, continuation(follow, [done], [])), undefined);
  const unrelated = turn(
    {
      messages: [
        ...exchange,
        { role: "assistant", content: [text] },
        { role: "user", content: [text] },
      ],
    },
    { content: [text] },
  );
  assert.equal(run(middle, unrelated), undefined);
  assert.equal(linkedSearch([original, hosted, final], final), undefined);
});

test("Claude Code token counts at tool boundaries cannot conceal a different user or system turn", () => {
  const note = {
    role: "system",
    content: "<total_tokens>14999971 tokens left</total_tokens>",
  };
  const search = [
    { role: "assistant", content: [use] },
    { role: "user", content: [result] },
    note,
  ];
  const follow = { type: "tool_use", name: "WebFetch", id: "follow" };
  const more = [
    { role: "assistant", content: [follow] },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "follow", content: "page" },
      ],
    },
  ];
  const hosted = child();
  const middle = turn({ messages: search }, { content: [follow] });
  const linked = (messages: object[]) => {
    const final = turn({ messages }, { content: [text] });
    return linkedSearch([original, hosted, middle, final], final);
  };
  assert.equal(linked([...search, ...more, note]), hosted);
  const wrapped = {
    ...note,
    content: `<system-reminder>\n${note.content}\n</system-reminder>`,
  };
  assert.equal(linked([...search, ...more, wrapped]), hosted);
  for (const invalid of [
    { ...wrapped, role: "user" },
    { ...wrapped, content: wrapped.content.replace("14999971", "extra") },
    {
      ...wrapped,
      content: wrapped.content.replace("\n", "\nMore instructions\n"),
    },
    { ...wrapped, content: wrapped.content + "continue" },
    { ...wrapped, content: "<system-reminder>\n" + note.content },
  ])
    assert.equal(linked([...search, ...more, invalid]), undefined);
  assert.equal(
    linked([...search, ...more, { ...note, role: "user" }]),
    undefined,
  );
  assert.equal(
    linked([
      ...search,
      ...more,
      { ...note, content: note.content + " New task" },
    ]),
    undefined,
  );
  assert.equal(
    linked([
      ...search,
      { role: "system", content: "New instructions" },
      ...more,
      note,
    ]),
    undefined,
  );
});
