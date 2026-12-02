import { randomUUID } from "node:crypto";
import { FIDELITY_POLICY_ECHO_HEADER } from "@tokedex/engine";

import { isRecord } from "../clients/types.ts";
import { TOOL_MARKER } from "../config/markers.ts";
import { MatrixError } from "../errors.ts";
import {
  TOOL_CUSTODY_LEDGER_PREFIX,
  custodyDigest,
  type ToolCustodyWitness,
} from "../mock/tool-custody-witness.ts";
import { toolPrompt } from "./prompts.ts";
import type { ExecutionContext } from "../clients/types.ts";

type Context = Pick<
  ExecutionContext,
  | "baseUrl"
  | "apiKey"
  | "requestHeaders"
  | "signal"
  | "allowLocalProvider"
  | "mockReplayDiagnostics"
> & { toolCustodyWitnessOrigin?: string };

function requireLoopback(origin: string | undefined): string {
  if (origin === undefined)
    throw new MatrixError("tool custody witness ledger is unavailable");
  const url = new URL(origin);
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username !== "" ||
    url.password !== ""
  )
    throw new MatrixError(
      "tool custody witness requires a loopback replay target",
    );
  return url.origin;
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new MatrixError(`tool custody witness: ${message}`);
}

async function assertCompactedToolCustody(context: Context) {
  check(
    context.allowLocalProvider && context.mockReplayDiagnostics,
    "only an orchestrated zero-egress replay may run this probe",
  );
  requireLoopback(context.baseUrl);
  const ledgerOrigin = requireLoopback(context.toolCustodyWitnessOrigin);
  const marker = `AA_CUSTODY_WITNESS_${randomUUID()}`;
  const readWitnesses = async (): Promise<readonly ToolCustodyWitness[]> => {
    const response = await fetch(
      `${ledgerOrigin}/_ledger/${TOOL_CUSTODY_LEDGER_PREFIX}${marker}`,
      { signal: context.signal, redirect: "error" },
    );
    const value: unknown = await response.json();
    check(
      response.ok && Array.isArray(value),
      "provider ledger cannot be read",
    );
    check(
      value.every(
        (entry) =>
          isRecord(entry) &&
          typeof entry.model === "string" &&
          Array.isArray(entry.calls),
      ),
      "provider ledger is malformed",
    );
    return value as ToolCustodyWitness[];
  };
  const post = async (body: Record<string, unknown>) => {
    const headers = new Headers(context.requestHeaders);
    headers.set("authorization", `Bearer ${context.apiKey}`);
    headers.set("content-type", "application/json");
    headers.set("x-tokedex-fidelity-policy", "strict");
    const response = await fetch(`${context.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: context.signal,
      redirect: "error",
    });
    const value: unknown = await response.json();
    return { response, value };
  };
  const prefix = [{ role: "user", content: `${toolPrompt()} ${marker}` }];
  const mint = {
    model: "google/gemini-3.8-flash",
    stream: false,
    max_tokens: 512,
    messages: prefix,
    tools: [
      {
        type: "function",
        function: {
          name: "bash",
          parameters: {
            type: "object",
            properties: {
              command: { type: "string" },
              description: { type: "string" },
            },
            required: ["command", "description"],
          },
        },
      },
    ],
  };
  check((await readWitnesses()).length === 0, "marker is not isolated");
  const first = await post(mint);
  check(first.response.status === 200, "mint request was not served");
  check(
    first.response.headers.get(FIDELITY_POLICY_ECHO_HEADER) === "strict",
    "mint policy was not strict",
  );
  check(
    isRecord(first.value) && Array.isArray(first.value.choices),
    "mint response is malformed",
  );
  const choice = first.value.choices[0];
  const assistant = isRecord(choice) ? choice.message : undefined;
  check(
    isRecord(assistant) &&
      Array.isArray(assistant.tool_calls) &&
      assistant.tool_calls.length === 1,
    "mint response must have exactly one handled tool call",
  );
  const call = assistant.tool_calls[0];
  check(
    isRecord(call) &&
      typeof call.id === "string" &&
      /^tokedex_public_tool_[0-9a-f-]+_0$/u.test(call.id) &&
      isRecord(call.function),
    "mint response did not enter public tool custody",
  );
  check(
    typeof call.function.name === "string" &&
      typeof call.function.arguments === "string",
    "minted function call is malformed",
  );
  const mintedWitnesses = await readWitnesses();
  check(
    mintedWitnesses.length === 1 && mintedWitnesses[0]?.key === "agent-tool",
    "mint must dispatch exactly once to its tool recording",
  );
  const expected = mintedWitnesses[0].expectedSignatureDigest;
  check(
    typeof expected === "string" && /^[0-9a-f]{64}$/u.test(expected),
    "mint fixture has no unique retained tool signature",
  );
  const output = {
    role: "tool",
    tool_call_id: call.id,
    content: `${TOOL_MARKER} ${marker}`,
  };
  const exact = await post({
    ...mint,
    messages: [...prefix, assistant, output],
  });
  check(exact.response.status === 200, "exact prefix was not served");
  check(
    exact.response.headers.get(FIDELITY_POLICY_ECHO_HEADER) === "strict",
    "replay policy was not strict",
  );
  const replayWitnesses = await readWitnesses();
  check(
    replayWitnesses.length === 2,
    "exact prefix must dispatch exactly once",
  );
  const replay = replayWitnesses[1];
  check(
    replay?.model === mintedWitnesses[0].model &&
      replay.key === "agent-post-tool" &&
      replay.calls.length === 1,
    "exact replay did not restore one call on its recorded provider",
  );
  const restored = replay.calls[0];
  check(
    restored?.name === call.function.name &&
      restored.argumentsDigest ===
        custodyDigest(JSON.parse(call.function.arguments)) &&
      restored.signatureDigest === expected,
    "exact replay did not restore the minted call and its real signature",
  );
  const changed = await post({
    ...mint,
    messages: [
      { role: "user", content: `Compacted prior conversation. ${TOOL_MARKER}` },
      assistant,
      output,
    ],
  });
  check(
    changed.response.status === 422 &&
      isRecord(changed.value) &&
      isRecord(changed.value.error) &&
      changed.value.error.code === "unsupported" &&
      typeof changed.value.error.message === "string" &&
      /\$\.input\[\d+\]\.providerState/u.test(changed.value.error.message) &&
      /signature cannot be restored/iu.test(changed.value.error.message) &&
      changed.value.error.message.includes("best_effort"),
    "changed prefix did not receive the named strict signature refusal",
  );
  check(
    (await readWitnesses()).length === replayWitnesses.length,
    "changed prefix reached the provider",
  );
  return {
    custody_exact_prefix_restored_signature: true,
    custody_compacted_prefix_refused_before_dispatch: true,
  };
}

export { assertCompactedToolCustody };
