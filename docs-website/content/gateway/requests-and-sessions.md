---
title: Find and inspect a request
description: Find a request by the ID a caller sends you, see which provider and model served it, what it cost and why it failed, and follow a session of related requests.
interfaces: [dashboard, http]
---

# Find and inspect a request

Look a request up by its request ID and see who sent it, which provider and model answered, what it cost and what went wrong.

:::when interface=dashboard

1. Open **Observability**.
2. On the **Requests** tab, paste the request ID, or the whole error message that holds it, into **Search requests**.
3. Press Enter, or choose **Open request**.

The request opens in a drawer, with its provider, model, status, key, finish reason, tokens and **Estimated cost**.

![A request open in Observability, showing its provider, model, status, cost and tokens](/images/dashboard/trace.png)

You need: an account that can see the key's requests. An organisation Owner, Admin or Viewer sees every request, a Workspace admin or Workspace viewer those of their workspace, and a Developer those of their own keys. Give someone who only investigates requests a Viewer or Workspace viewer role, which reads without changing anything.

:::

:::when interface=http

```bash
curl -sS "$TOKEDEX_URL/observability/v1/calls?requestId=<request-id>" \
  -H "Authorization: Bearer $TOKEDEX_ADMIN_KEY"
```

```json
{
  "data": [{
    "id": "0c570d31-d4fa-463b-ab14-626096b51c5e",
    "trajectoryId": "0c570d31-d4fa-463b-ab14-626096b51c5e",
    "provider": "anthropic",
    "model": "{{models.anthropic}}",
    "status": "ok",
    "durationMs": 9,
    "costUsd": 0.0000024,
    "error": null,
    "keyId": "01M7V8SE8TMJ773PVSMM5ZANGJ",
    "workspaceId": "ws_default"
  }]
}
```

You need: an admin key with the `admin` or `operator` preset in `TOKEDEX_ADMIN_KEY`, and `export TOKEDEX_URL='http://127.0.0.1:4000'`. A key with only `usage.read`, such as the `viewer` preset, also reads requests; give a script that only reads requests that preset, the smallest that works.

:::

The request ID is in every response's `x-request-id` header, and the OpenAI and Anthropic SDKs show it on an error as `request_id`. [Errors, limits and request IDs](/gateway/errors-and-limits#make-a-request-easy-to-find) shows callers how to send it to you. Ask the caller for the request ID first: one search finds the request by it, and search never matches prompt text.

## Request details

:::when interface=dashboard

| Tab | Shows |
| --- | --- |
| **Summary** | The number of requests, cost, response time, tool calls and tokens, with a breakdown by model |
| **Requests** | Each request's provider, model, status, key, finish reason, tokens and error |
| **Timeline** | When each request started and how long it took |
| **Raw** | The stored record as JSON |

A request sent to a router shows the model that answered, with the router ID as its **Model alias**. A request's text shows only if the gateway captured it; otherwise it reads **Text not captured**. See [What the gateway records](/gateway/recording-and-retention).

:::

:::when interface=http

For everything the gateway stored, request the whole trace by the `trajectoryId`:

```bash
curl -sS "$TOKEDEX_URL/observability/v1/traces/<trajectory-id>" \
  -H "Authorization: Bearer $TOKEDEX_ADMIN_KEY"
```

It holds the totals, every request in `calls`, with its tokens, cost, finish reason and error, and the gateway's routing steps in `events`. `title` is the model ID the caller sent. A request's `request` and `response` text appear only if the gateway captured them; see [What the gateway records](/gateway/recording-and-retention).

:::

The request shows the model that answered. If fallback ends with a different error from an earlier model, the error message also names the last earlier model that failed and its error.

### Add a task to Optima

In the Tokedex dashboard, open **Observability** and select a request with a captured user message. Choose **Create benchmark in Optima**. Only the selected user message is included by default.

1. Review the message and remove secrets and personal data. If available, you can include the system prompt, the public model that served the request and its reasoning effort.
2. Optionally, enter answer criteria or choose **Use response as correct answer**. Check the answer and edit it if needed. Only the final user message can use the recorded response.
3. Choose **Send to Optima** to send the reviewed fields to Artificial Analysis. In [Optima](https://artificialanalysis.ai/optima), choose a new or existing Q&A draft. You decide when to run it.

## Failed requests

:::when interface=dashboard

A request the gateway refused, or that failed at the provider with an authentication, rate-limit or server error, shows **What to do**: what the error means and a button to each page where you can fix it. Choose **Errors only** to list only failed requests.

:::

:::when interface=http

A failed request has `status` `error` and an `error` object with its code and type. `GET /observability/v1/traces?status=error` lists failed requests.

:::

For what each error code means to a caller, see [Errors, limits and request IDs](/gateway/errors-and-limits).

## Follow a whole session

A session groups the requests of one run, such as a coding agent's task. Claude Code, Codex, OpenCode, Grok Build, Mistral Vibe, Mirror, Kimi Code and goose send a session ID themselves. The gateway also reads `x-tokedex-trajectory-id`, LiteLLM's `x-litellm-session-id`, Helicone's `helicone-session-id` and `x-session-id`; when a request sends more than one, `x-tokedex-trajectory-id` wins. Have your own agents and batch jobs send it, so a failed request is found with the run it belongs to. A session belongs to the key that sent it.

Copilot CLI, Pi and DeepSeek Harness send no session ID. When you connect one from **Connect your coding agent**, its requests carry an `agent:` tag, and the gateway groups them by how the task began: the system prompt and the first message. Two tasks that begin with the same prompt join one session, and an agent that compacts its history starts a new one. A request that offers the model no tools, such as one that only titles the task, joins no session.

:::when interface=dashboard

Open the **Sessions** tab and choose a session. The same tabs cover all its requests. In **Playground**, **View trace in Observability** opens the run as a session.

:::

:::when interface=http

Search for the session ID the client sent, then request that trace:

```bash
curl -sS "$TOKEDEX_URL/observability/v1/traces?search=nightly-eval-42" \
  -H "Authorization: Bearer $TOKEDEX_ADMIN_KEY"
```

```json
{ "data": [{ "id": "ses_cdbaf2bcf3be0c38bb1e2ec4bb5c04d6", "title": "{{models.openai}}", "callCount": 2 }] }
```

:::

## List recent requests

:::when interface=dashboard

**Requests** lists every request you can see, newest first. Narrow it with the time range, the provider list and **Errors only**, or search by model, provider, project or tag. **Export** downloads what is listed; export requests you must keep longer than the gateway keeps traces, since it deletes the oldest.

![The Observability page listing requests with their model, key, tokens, duration and cost](/images/dashboard/observability.png)

:::

:::when interface=http

`GET /observability/v1/traces` lists traces newest first. Filter with `since` and `until` (ISO times), `status`, `provider`, `model`, `tag`, `project`, `keyId`, `workspaceId` and `search`, and page with `limit` and the `cursor` from `page.next`.

:::

Search matches IDs, models, providers, projects, tags and session IDs, never prompt or response text.

## A request cannot be found

:::when interface=dashboard

The page says **No request** with the ID, and lists the reasons:

:::

:::when interface=http

An empty `data` list means the gateway has no record of it, for one of these reasons:

:::

- it is older than the gateway keeps; see [What the gateway records](/gateway/recording-and-retention#trace-retention);
- it was sent with `x-tokedex-trace: false`, or while recording was off;
- it was sent a moment ago and is still being written;
- it was sent in another workspace, or with a key whose requests you cannot see;
- another replica served it, and the replicas share no database.

To find every request in one place, give several replicas a shared database, as [Deploy to production](/gateway/deploy) does.

Next: [What the gateway records](/gateway/recording-and-retention), [Spend and usage](/gateway/spend-and-usage) or [Export traces with OpenTelemetry](/gateway/export-traces).
