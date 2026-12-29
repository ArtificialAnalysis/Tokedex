import { type CanonicalResponseRequest, type OutputItem, type ToolDefinition, canonicalJson, FidelityError, type JsonObject } from '@tokedex/core/ir';
import type { GeminiRequestContract } from './request-options.js';
import { type GeminiBuiltInTool, GEMINI_BUILT_IN_TOOLS, builtInToolProblem, retrievalConfigProblem } from '../built-in-tools.js';

const GOOGLE_FUNCTION_TOOL_CODE =
  "provider.fidelity.google.function_tool_required";

export const GOOGLE_SERIAL_TOOL_INSTRUCTION =
  "Call at most one function before receiving its result.";

// Gemini has no custom tool, so one is sent as a function taking a single
// string. Its calls come back under the same name, which the decoders turn
// back into custom tool calls.
export const CUSTOM_TOOL_INPUT = "input";

/** The custom tool names a request declares, for the decoders. */
export function geminiCustomToolNames(
  request: CanonicalResponseRequest,
): ReadonlySet<string> {
  return new Set(
    (request.tools ?? []).flatMap((tool) =>
      tool.type === "custom" ? [tool.name] : [],
    ),
  );
}

export function isToolCall(item: OutputItem): boolean {
  return item.type === "function_call" || item.type === "custom_tool_call";
}

/** A declared custom tool's call: the string its single input carries. */
export function customToolInput(args: unknown, name: string): string {
  const value =
    typeof args === "object" && args !== null && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : undefined;
  const input = value?.[CUSTOM_TOOL_INPUT];
  if (
    value === undefined ||
    Object.keys(value).length !== 1 ||
    typeof input !== "string"
  )
    throw new TypeError(
      `Gemini custom tool ${name} call args are not a single string`,
    );
  return input;
}

// Only the compiled request contract carries a custom tool; a Group there
// admits the approximation and reports it. Every other caller still gets
// the function-tool refusal.
export function customToolsCarried(requestContract: GeminiRequestContract): boolean {
  return requestContract === "google.generate-content.request.v2";
}

export function encodeTools(
  tools: readonly ToolDefinition[],
  requestContract: GeminiRequestContract,
): unknown[] {
  const functions = tools.map((tool, index) => {
    if (tool.type === "custom" && customToolsCarried(requestContract))
      return {
        name: tool.name,
        ...(tool.description != null ? { description: tool.description } : {}),
        parametersJsonSchema: {
          type: "object",
          properties: {
            [CUSTOM_TOOL_INPUT]: {
              type: "string",
              ...(tool.format != null
                ? {
                    description: `Input constrained by the caller's custom format: ${JSON.stringify(canonicalJson(tool.format))}`,
                  }
                : {}),
            },
          },
          required: [CUSTOM_TOOL_INPUT],
        },
      };
    if (tool.type !== "function")
      throw new FidelityError([
        {
          code: GOOGLE_FUNCTION_TOOL_CODE,
          path: `$.tools[${index}]`,
          feature: `${tool.type} tool`,
          fidelity: "unsupported",
          reason:
            "Native Gemini GenerateContent can represent declared tools only as functionDeclarations.",
        },
      ]);
    return {
      name: tool.name,
      ...(tool.description != null ? { description: tool.description } : {}),
      ...(Object.prototype.hasOwnProperty.call(tool, "parameters")
        ? { [tool.extensions?.['google.gemini']?.functionParametersField === 'parameters' ? 'parameters' : 'parametersJsonSchema']: tool.parameters }
        : {}),
    };
  });
  return functions.length > 0 ? [{ functionDeclarations: functions }] : [];
}

/** The function names a required `allowed_tools` choice limits Gemini's ANY mode to. */
export function geminiAllowedFunctionNames(
  choice: Extract<NonNullable<CanonicalResponseRequest["toolChoice"]>, { type: "allowed_tools" }>,
): string[] | undefined {
  if (choice.mode !== "required" || choice.tools.length === 0) return undefined;
  const names = choice.tools.map((tool) => (tool.type === "function" ? tool.name : undefined));
  return names.every((name): name is string => name !== undefined) ? names : undefined;
}

/**
 * The first problem with a request's built-in tools extension, as a path
 * under it and a reason. Each Tool entry names exactly one built-in tool, at
 * most once, and the `toolConfig` holds only the fields those tools read.
 */
export function builtInBagProblem(values: Readonly<Record<string, unknown>>): { readonly at: string; readonly reason: string } | undefined {
  const stray = Object.keys(values).find((key) => key !== "tools" && key !== "toolConfig");
  if (stray !== undefined) return { at: `.${stray}`, reason: "is not a built-in tool field" };
  const tools = values["tools"];
  if (tools !== undefined) {
    if (!Array.isArray(tools)) return { at: ".tools", reason: "expected an array" };
    const seen = new Set<string>();
    for (const [index, tool] of tools.entries()) {
      if (typeof tool !== "object" || tool === null || Array.isArray(tool)) return { at: `.tools[${index}]`, reason: "expected an object" };
      const keys = Object.keys(tool);
      const name = keys[0] as GeminiBuiltInTool | undefined;
      if (keys.length !== 1 || name === undefined || !(GEMINI_BUILT_IN_TOOLS as readonly string[]).includes(name))
        return { at: `.tools[${index}]`, reason: `expected exactly one of ${GEMINI_BUILT_IN_TOOLS.join(", ")}` };
      if (seen.has(name)) return { at: `.tools[${index}].${name}`, reason: "names a built-in tool twice" };
      seen.add(name);
      const problem = builtInToolProblem(name, (tool as JsonObject)[name]);
      if (problem !== undefined) return { at: `.tools[${index}].${name}${problem.at}`, reason: problem.reason };
    }
  }
  const config = values["toolConfig"];
  if (config !== undefined) {
    if (typeof config !== "object" || config === null || Array.isArray(config)) return { at: ".toolConfig", reason: "expected an object" };
    for (const [key, value] of Object.entries(config)) {
      if (key === "retrievalConfig") {
        const problem = retrievalConfigProblem(value);
        if (problem !== undefined) return { at: `.toolConfig.retrievalConfig${problem.at}`, reason: problem.reason };
      } else if (key === "includeServerSideToolInvocations") {
        if (typeof value !== "boolean") return { at: `.toolConfig.${key}`, reason: "expected a boolean" };
      } else {
        return { at: `.toolConfig.${key}`, reason: "is not a built-in tool control" };
      }
    }
  }
  return undefined;
}
