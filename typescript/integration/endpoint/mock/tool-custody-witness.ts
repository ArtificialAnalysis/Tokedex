import { createHash } from "node:crypto";

import { canonicalStringify } from "./fixtures.ts";
import { isRecord } from "../clients/types.ts";

const TOOL_CUSTODY_LEDGER_PREFIX = "tool-custody:";
const WITNESS_PATTERN = /AA_CUSTODY_WITNESS_[0-9a-f-]{36}/gu;

export type ToolCustodyWitness = {
  model: string;
  key: string | undefined;
  expectedSignatureDigest?: string;
  calls: readonly {
    name: string;
    argumentsDigest: string;
    signatureDigest: string | null;
  }[];
};

function custodyDigest(value: unknown): string {
  return createHash("sha256").update(canonicalStringify(value)).digest("hex");
}

function googleParts(body: unknown): Record<string, unknown>[] {
  if (!isRecord(body)) return [];
  const contents = Array.isArray(body.contents)
    ? body.contents
    : Array.isArray(body.candidates)
      ? body.candidates.map((candidate) =>
          isRecord(candidate) ? candidate.content : undefined,
        )
      : [];
  return contents.flatMap((content) =>
    isRecord(content) && Array.isArray(content.parts)
      ? content.parts.filter(isRecord)
      : [],
  );
}

/** Replay-only observations retain digests, never signed provider state. */
function createToolCustodyWitnessLedger(
  fixtures: Readonly<
    Record<string, { responses: Record<string, { body: unknown }> }>
  >,
) {
  const witnesses = new Map<string, ToolCustodyWitness[]>();
  return {
    record(request: {
      body: unknown;
      provider: string;
      wire: string;
      key?: string;
      model?: string;
    }): void {
      if (request.provider !== "google" || request.wire !== "generate-content")
        return;
      const markers = new Set(
        JSON.stringify(request.body).match(WITNESS_PATTERN) ?? [],
      );
      if (markers.size === 0) return;
      const model = request.model ?? "";
      const recorded =
        fixtures["google/generate-content/agent-tool"]?.responses[model];
      const fixtureCalls = googleParts(recorded?.body).filter((part) =>
        isRecord(part.functionCall),
      );
      const signature =
        fixtureCalls.length === 1
          ? fixtureCalls[0]?.thoughtSignature
          : undefined;
      const witness: ToolCustodyWitness = {
        model,
        key: request.key,
        ...(typeof signature === "string" && signature.length > 0
          ? { expectedSignatureDigest: custodyDigest(signature) }
          : {}),
        calls: googleParts(request.body).flatMap((part) => {
          if (!isRecord(part.functionCall)) return [];
          return [
            {
              name: String(part.functionCall.name),
              argumentsDigest: custodyDigest(part.functionCall.args),
              signatureDigest:
                typeof part.thoughtSignature === "string"
                  ? custodyDigest(part.thoughtSignature)
                  : null,
            },
          ];
        }),
      };
      for (const marker of markers) {
        const entries = witnesses.get(marker) ?? [];
        entries.push(witness);
        witnesses.set(marker, entries);
      }
    },
    ledger(id: string): readonly ToolCustodyWitness[] | undefined {
      if (!id.startsWith(TOOL_CUSTODY_LEDGER_PREFIX)) return undefined;
      const marker = id.slice(TOOL_CUSTODY_LEDGER_PREFIX.length);
      if (!/^AA_CUSTODY_WITNESS_[0-9a-f-]{36}$/u.test(marker)) return undefined;
      return witnesses.get(marker) ?? [];
    },
  };
}

export {
  TOOL_CUSTODY_LEDGER_PREFIX,
  createToolCustodyWitnessLedger,
  custodyDigest,
};
