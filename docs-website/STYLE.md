# Writing style for the Tokedex docs

This guide covers every page in `content/` and the READMEs that repeat it. The pages in `content/gateway/` also ship inside the gateway dashboard at `/docs/`, so the website and the in-app docs follow one standard.

Write for a developer who wants to finish a task. Say what to do, show the command or code, and state the result. Leave out how Tokedex is built.

## Choose a page type

Every page is one type. The type fixes the outline.

| Type | Use it to | Outline |
|---|---|---|
| Overview | Introduce a product area | What it is, in two sentences. What you can do with it. Where to start. |
| Quickstart | Get a first result in ten minutes | The outcome in one sentence. Prerequisites. Numbered steps. Next steps. |
| How-to | Complete one task | One-sentence intro. Prerequisites. A heading for each task. Next steps. |
| Concept | Explain how something behaves | What it is. When to use it. How it behaves. Limits. Related pages. |
| Reference | Look something up | Tables and signatures. No narrative. |
| Troubleshooting | Fix a problem | A heading for each symptom, then the cause and the fix. |

If a page needs two outlines, split it and link the halves.

The guides in `content/sdk/` and `content/gateway/` do not use these types. They follow [Write guides one view at a time](#write-guides-one-view-at-a-time). The types cover the contributor and shared pages.

## Write the page

- Address the reader as "you". Use the present tense and the active voice.
- Write steps as instructions: "Open **API keys**", not "You can open the API keys page".
- Start a task heading with a verb: "Create an API key". Give a section that explains or lists a noun phrase: "Roles", "Model row fields". Never write a heading as a question, and use sentence case for every heading and title.
- Open the page with what the reader gets from it. Do not open with background.
- Keep a paragraph to four sentences and one idea.
- Use a numbered list for steps, a bulleted list for three or more parallel items, and a table for options that share attributes.
- Give each step one action. Put the expected result after the action.
- End a quickstart or how-to with **Next steps**: one sentence of links.
- Define a term once, on the page that owns it. Link to that page from everywhere else.
- Link instead of repeating. A second copy of a procedure goes stale.

Use British spelling in prose (organisation, catalogue, behaviour). Quote a UI label exactly as the dashboard shows it.

## Leave these out

A customer page does not contain:

- **Internal names.** Functions, classes and terms that a user never types or sees, such as `serveCompiled`, DeploymentGroup, "compiled authority", "admission" and "projection".
- **Evidence.** Source file paths, conformance vectors, spec references, audit dates and links to repository ledgers.
- **History.** "Formerly", "no longer accepted", "retired", "unchanged". Describe the product as it is.
- **Defensive negation.** "X does not mean Y" answers a question the reader did not ask. Say what X does.
- **Notes to maintainers.** Repository layout, build internals and comments about how the page is generated.
- **Other gateways.** The docs describe one gateway. Call it "the gateway".
- **Filler.** "Note that", "simply", "under the hood", "it's worth", and a closing sentence that restates the section.

The contributor guide in `content/guides/`, which is not published, may name internals. It follows every other rule.

## Use one name for each thing

Use “language model”, “model” or “language” in prose. Reserve `LLM` for literal names and identifiers, such as package names, commands, URLs and telemetry fields.

| Write | For | Not |
|---|---|---|
| API key | A `tokedex_ik_…` key that calls models | inference key, gateway key, client key |
| admin key | A `tokedex_mk_…` key that calls management endpoints | management key |
| master key | The key that signs in to the dashboard on a new installation | root key, operator key |
| virtual key | A `tokedex_vk_…` key listed in a declarative configuration file | file key, config key |
| provider | A model vendor, such as OpenAI or Anthropic | upstream, vendor, host |
| provider credentials | The provider API keys the gateway holds | upstream keys, secrets |
| model ID | The string a request puts in `model` | model name, slug, address |
| router | A model ID that chooses among several models for each request, such as the built-in `aa/…` ones; on SDK pages, where `router` is also the object you call, write "router ID" or name the ID | router model, alias, virtual model, group |
| workspace | A group of people, keys, budgets and policies | project, team, tenant |
| trace | The record of one request in **Observability** | log, span, event |
| store mode | The default gateway mode, managed from the dashboard | control-plane mode |
| declarative mode | The gateway started from a file with `--config` | config mode, file mode |
| the SDK | The `tokedex` library for TypeScript, Python and Rust | the client, the facade |
| the gateway | The self-hosted HTTP server and its dashboard | the proxy, the host |
| the CLI | The `tdx` command from the `@tokedex/cli` package, which manages a running gateway | the admin CLI, the management CLI |

Dashboard pages take their sidebar labels, in bold: **Home**, **Observability**, **Usage**, **Spend & budgets**, **API keys**, **Playground**, **Alerts**, **Settings**, **Providers**, **Models**, **Pricing**, **Workspaces**, **Members**, **Audit log**. Write a path through the UI with an arrow: **API keys → Create key**.

Name the three client APIs in full: OpenAI Chat Completions, OpenAI Responses, Anthropic Messages.

## Use one set of example values

| Value | Write |
|---|---|
| Gateway address | `http://127.0.0.1:4000` locally, `https://gateway.example.com` deployed |
| OpenAI-style base URL | `TOKEDEX_BASE_URL='http://127.0.0.1:4000/v1'` |
| Anthropic-style base URL | The gateway address, without `/v1` |
| Gateway address in a command | `$TOKEDEX_URL`, set with `export TOKEDEX_URL='http://127.0.0.1:4000'`, for Anthropic-style, management, Batch and health paths |
| API key | `$TOKEDEX_API_KEY`, set with `export TOKEDEX_API_KEY='<your-api-key>'` |
| Admin key | `$TOKEDEX_ADMIN_KEY` |
| Master key | `$TOKEDEX_MASTER_KEY` |
| Install the CLI | Link to [Install the CLI](content/cli/quickstart.md#install-the-cli) |
| Sign in the CLI | `tdx auth login --host http://127.0.0.1:4000`, approved in the browser |
| The CLI in a script | `export TOKEDEX_HOST='http://127.0.0.1:4000'` and `export TOKEDEX_TOKEN='<your-admin-key>'` |
| Provider key | The provider's own variable, such as `OPENAI_API_KEY` |
| Model | `gpt-6-luna` with every client and API, so switching either never changes the model; `gemini-3.5-flash-lite` on Gemini GenerateContent, which serves only Google's models; `claude-haiku-5-5` only where a sample needs a second provider's model or an Anthropic-only feature, such as an Anthropic file ID or Batch job |
| A model the reader must supply | A placeholder such as `<model-id>`, with the sentence that says where to find one |
| Install the TypeScript SDK | `npm install @tokedex/sdk`; run a file with `npx tsx hello.ts` |
| Install the Python SDK | `uv add tokedex` |
| Install the Rust SDK | `cargo add tokedex` |

- Send a conversation as structured `messages`: `[{ role: 'user', content: '…' }]`. On OpenAI Responses, use `input`.
- Use a router (`aa/…`) only in a section that teaches routers.
- Use npm in every TypeScript command a reader runs in their own project. pnpm appears only where the reader works inside this repository, and as the second option for running the gateway from source.

## Show the SDK through the Router object

The `Router` object is the SDK's main interface, and each of its properties names the API it speaks. Lead with it on every SDK page.

| To show | Write |
|---|---|
| An OpenAI Responses call | `router.responses.create({ model, input })` |
| An OpenAI Chat Completions call | `router.chat.completions.create({ model, messages })` |
| An Anthropic Messages call | `router.messages.create({ model, messages })` |
| A Gemini GenerateContent call | `router.generateContent.create({ model, contents })` |
| Streaming | `.stream(…)` on the same property |
| Structured output | `router.responses.parse({ model, input, textFormat })` |
| A tool loop | `runTools(router, …)`, or `streamTools(router, …)` for its events |
| The models you can call | `router.models.list()` |
| A Batch job | `router.batches.create(…)` |
| The same calls through a gateway | `new Router({ baseUrl, apiKey })` |

- The first sample on a page creates the object: `const router = new Router();`. Later samples reuse `router`.
- Each property takes and returns that API's own request and response fields. Read a reply the way that API's own client does, such as `completion.choices[0]?.message.content`.
- List the APIs in this order: Responses, Chat Completions, Messages, Gemini.
- Use `gpt-6-luna` on Responses, Chat Completions and Messages, and `gemini-3.5-flash-lite` on Gemini GenerateContent, which takes Google's Gemini and Gemma models. Say "most models" work on the first three APIs, never "any model": a few built-in models are served on one API only, and `router.models.list()` shows which.
- Leave the output limit (`max_output_tokens`, `max_completion_tokens`, `max_tokens`, `maxOutputTokens`) out of a sample unless the sample is about it. Readers copy samples and change the prompt, and a reasoning model's thinking counts against the same limit, so a small one can cut the reply off. A sample that calls through Anthropic's own SDK, builds an Anthropic Batch item, or runs tools over Messages at a model the gateway does not list must send a limit: use 128000, the most a Claude model can return. Anthropic's SDK refuses a non-streaming call above about 21,000 tokens, so a sample that sends 128000 through it streams (`messages.stream(...)`).
- Python samples use the synchronous `Router` in a `with` block. Show `AsyncRouter` where a page is about async code or streaming. Rust samples build the object with `Router::builder().build()?` and reach each API through a method, such as `router.chat().completions()`.
- `createRouter` and the `chat`, `stream`, `structured` and `run` functions come from the core package (`@tokedex/core`, `tokedex.core`, `tokedex_core`), and provider clients from the provider packages. Use them only on the pages that need what the `Router` object lacks: your own routes, hooks, sinks and telemetry. Say so in the page's first paragraph.
- Explain behaviour in the reader's terms. "The catalogue" is the list of models built into Tokedex; define it where a page first needs it, and never use it to explain why something happens.
- Never write a key that looks real. Use a placeholder in angle brackets or an environment variable.
- Say when a command calls a provider and can incur charges.

## Write guides one view at a time

A reader of a guide makes a choice once, and everything on the page, prose and code, then shows only that view. A Python reader on Chat Completions never sees a TypeScript name or a Responses field, and an admin who works in the dashboard never sees a curl command. The bar at the top of the page holds the switches.

| Switch | Frontmatter | Choices | Use it on |
|---|---|---|---|
| Language | none: it appears when the page has language-dependent content | TypeScript, Python, Rust | SDK guides, and gateway guides with client code |
| API | `apis` | OpenAI Responses, OpenAI Chat Completions, Anthropic Messages, Gemini GenerateContent | SDK guides, and the gateway's API reference |
| Client | `clients` | OpenAI SDK, Anthropic SDK, curl, Tokedex SDK | Gateway guides for the developer who calls the gateway |
| Using | `interfaces` | Dashboard, HTTP API | Gateway guides for the admin |
| Run with | `platforms` | Docker, npm, Kubernetes | The quickstart, and the recovery and troubleshooting pages |

Give a page a switch only if two of its readers would otherwise read each other's text. List only the choices the page is true and useful for; the first is the default.

### Page rules

- **Open with the result.** After the title and one sentence that says what the reader gets, the first thing on the page is the thing itself: a complete program and its output, a command and what it prints, a request and its response, or the dashboard steps and a screenshot of where they end. No prerequisites section. One line under it says what the reader needs; on a gateway guide it starts "You need:" and names the role, key or tool.
- **One task or topic per section.** Each `##` heading names one thing the reader wants to do or know: a verb phrase for a task ("Create a workspace"), a noun phrase for an explanation ("Roles"), never a question. Keep headings outside view blocks, the same in every view.
- **Lead a section with code when the answer is code**, then at most three short sentences. When the answer is a rule or a choice, write a short list or two sentences.
- **Never write a variant inline**, such as "`x` (`y` in Python)", an "… over HTTP" subsection or "(on Kubernetes, …)". Use an inline variant, or a view block when the sentence itself differs.
- **Give guidance, with its reason.** A page does not stop at describing the options. Where it lists options, say which to start with and when to pick each other one, in a "Use it when" column or a sentence after the list. Where the reader picks a value, say what to start with and what to watch to adjust it. Say what a careful operator or developer does around the task, and what is easy to get wrong. Every piece of advice carries its reason in a clause or a sentence, and rests on product behaviour, another guide, or the repository's operator guidance: no numbers or claims you cannot point to. Put it where the reader decides; use `> **Tip:**` for a better way at one step; and collect three or more page-level practices in a closing section named "Recommendations", each item a bold imperative and its reason. Aim for at least three pieces of guidance on a guide, two on a quickstart or overview.
- **Put a caveat where it applies.** State the rule that holds for nearly every reader, then the exception, in the section it qualifies and in the view it is true for. Who may do a step goes beside the step, or in the "You need:" line when it gates the page. A pointer to another page goes in the closing "Next:" line. Do not end a page with a "Limits" list. A page keeps a closing section only for three or more product constraints that qualify the whole page, named for what it holds: "Quotas and defaults" for numbers, lifetimes and defaults, a heading that names their shared subject, or "Known limitations". Where a job can be done in one view only, say so in that view.
- **Show the point.** Where the provider does not matter, call models from different providers. Where the same code runs through a gateway, show the one-line change.
- **Keep it short.** Per view, at most about 600 words of prose, and about 400 on an overview or quickstart.
- **Share what is the same.** Put text and samples outside the view blocks when they do not change by view. A later fragment continues the opening sample; it does not repeat it.
- **End with one line** that links the two or three pages a reader most likely wants next.
- **Make it true in every view.** Check each statement against the source for the view it appears in. Run the opening sample against a fake provider, and every command and request on a gateway guide against a local gateway, so each output block shows what really comes back.

A gateway guide also follows these:

- **One reader per page.** The developer who calls the gateway, the admin who works in the dashboard, or the operator who runs the deployment. Link to another reader's job; do not explain it.
- **Dashboard steps** are a numbered list of at most seven steps, with each label in bold exactly as the dashboard shows it, followed by what the reader sees when it worked.
- **The HTTP API view** is the same job as requests and their responses. Say which admin key preset or permission it needs.

### Syntax

| To | Write |
|---|---|
| Offer a switch | Its list in the frontmatter, such as `apis: [responses, chat, messages, gemini]` or `interfaces: [dashboard, http]` |
| Show a block in some views | `:::when lang=py`, `:::when api=chat,messages lang=ts` or `:::when interface=http`, closed by `:::`. Each marker stands alone as a paragraph. Blocks do not nest; put every condition on one opener. |
| Name something that differs by language | `[[maxSteps\|max_steps]]` or `[[a\|b\|c]]`, in the order TypeScript, Python, Rust. It renders as inline code. |
| Name the selected choice | `[[api-name]]`, `[[client-name]]`, `[[interface-name]]` or `[[platform-name]]` |
| Vary a short phrase by choice | `[[api responses=… \| chat=… \| messages=… \| gemini=…]]`, and the same with `client`, `interface` or `platform`, with one value for each choice the page offers. A value is plain text, or inline code when wrapped in backticks; it takes no bold or italic. |
| Show code per language | Adjacent fences that share `tab=<group>`. A group may hold only some languages. |
| Show code per choice | One tab group inside each `:::when` block, with a different group name in each. |
| Show what a sample returns | A `text` or `json` fence right after the sample. |

The condition keys are `lang`, `api`, `client`, `interface` and `platform`.

| Key | Ids |
|---|---|
| `lang` | `ts`, `py`, `rust` |
| `api` | `responses`, `chat`, `messages`, `gemini` |
| `client` | `openai`, `anthropic`, `curl`, `tokedex` |
| `interface` | `dashboard`, `http` |
| `platform` | `docker`, `npm`, `kubernetes` |

Inside a table cell, escape the bar in a variant with a backslash. The site build and `scripts/check-links.mjs` fail on a malformed, unknown, unclosed or nested block, with the line number.

## Keep the three sections apart

The site has three sections, **Gateway**, **SDK** and **CLI**, each with its own sidebar. A page belongs to one of them. A page that serves every reader, such as "For agents", is listed in every sidebar and written for all of them.

- A gateway page shows requests a client sends to the gateway. An SDK page shows calls on the `Router` object. A CLI page shows `tdx` commands and the JSON they print. Do not teach one inside the other; link across instead.
- A CLI page links to the gateway page that explains a concept, such as presets or budgets, rather than explaining it again. The `tdx` command reference in `content/cli/reference/` is generated from the CLI's command schema, with a paragraph many commands share explained once on its index; change the help text, then run `pnpm --filter @tokedex/cli docs:generate` from `typescript/`.
- Name the destination section when linking across sections, as in `See [Deploy to production](/gateway/deploy) in the gateway docs.`

## Show gateway requests with curl

A request to the gateway is shown as a curl command: in the curl view of a page with a Client switch, in the HTTP API view of a page with a Using switch, and wherever a page has neither. It works from any language and can be pasted into a terminal.

```bash
curl -sS "$TOKEDEX_BASE_URL/chat/completions" \
  -H "Authorization: Bearer $TOKEDEX_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-6-luna",
    "messages": [{ "role": "user", "content": "Reply with exactly the word \"hello\"." }]
  }'
```

- Use the variables from the example-values table, one flag per line, and a JSON body the reader can edit.
- After the command, show the part of the response the reader should check, in a `json` or `text` fence, trimmed to the fields that matter.
- Say which key the request needs: an API key, an admin key or the master key.
- Where a reader can do something over HTTP, the HTTP API view shows it. A task that exists only in the dashboard is named in the HTTP API view of the section it belongs to.

## Write for production on Kubernetes

Docker Compose is the quick start and the way to try the gateway on one machine. Nobody runs it in production. Production means Kubernetes with the Helm chart, and managed Postgres and Redis for more than one replica.

- An operations page (deploying, HTTPS, single sign-on, shared state, backup, restore, upgrades) covers Kubernetes only, with no Docker view. Docker appears on the quickstart, and on the recovery and troubleshooting pages for a reader whose local gateway is the one that broke.
- Name what the reader's platform already does for them, such as a managed database's backups, and document only what the gateway adds.

## Format code and notes

- Tag every fence with its language. Use `bash` for shell commands.
- Show the same example in TypeScript, Python and Rust with `tab=<group>` fences, in that order.
- CI compiles every `ts`, `python` and `rust` fence. See [README.md](README.md#editing-content) for the `check=` attributes.
- Keep a sample to the lines the task needs. Put the result in a comment or in the sentence after the fence.
- Write a note as a blockquote that starts with a bold label: `> **Note:**`, `> **Tip:**`, `> **Important:**` or `> **Warning:**`. Use at most one in a section. If a section needs two, the content belongs in the text.
- Give every image alt text that says what the screenshot shows.

## Keep what tests pin

Some titles, headings and code blocks are checked by tests or linked from the dashboard. Before you rename a heading or move a page, read "Editing content" in [README.md](README.md#editing-content).

## Check the page before you publish

A page is ready when every answer is yes.

**Readable**

- Does the page follow the outline for its type?
- Can a new user act on it from top to bottom without rereading?
- Does every heading say what the section lets the reader do?
- Is the page free of internal names, evidence, history and defensive negation?

**Concise**

- Would the reader lose something they need if you cut any sentence?
- Is everything said once, here or on the page that owns it?

**Correct**

- Have you traced every claim, flag, variable, endpoint, default and UI label to the code or the running product?
- Have you run every command on the page?
- Does every code sample compile, and does every link and anchor resolve?

**Standard**

- Do the terms and example values match the tables above?
- Does the same task read the same way on every page that mentions it?
