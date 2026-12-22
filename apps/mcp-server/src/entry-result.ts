import type { AgentSessionClient } from "@icm/agent-client";
import { ToolFailure } from "./operations.js";

/** A successful transport can still leave edit actions unfinished. */
export function incompleteEdit(value: unknown) {
  return (
    value !== null &&
    typeof value === "object" &&
    "outcome" in value &&
    (value.outcome === "partial" || value.outcome === "refused")
  );
}

/**
 * Adapter presentation only. Keep the historical CLI JSON shape as well as MCP.
 * Text is compact JSON: a host pays for every byte, and indentation made a
 * contract lookup 2.4–3.5 times its size.
 */
export function entryResult(name: string, result: unknown) {
  if (result instanceof ToolFailure) return textResult(result.value, true);
  const failed =
    incompleteEdit(result) ||
    (result !== null &&
      typeof result === "object" &&
      "ok" in result &&
      result.ok === false);
  if (name === "render" && !failed) {
    const response = result as Awaited<
      ReturnType<AgentSessionClient["render"]>
    > & { png?: { data: string } | { omitted: string } };
    const { png } = response;
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({
            revision: response.revision,
            mode: response.artifact.mode,
            byteLength: response.artifact.byteLength,
            sha256: response.artifact.sha256,
            diagnostics: response.diagnostics.length,
            ...(png && "omitted" in png ? { pngOmitted: png.omitted } : {}),
          }),
        },
        {
          type: "image" as const,
          data: response.artifact.data,
          mimeType: "image/svg+xml",
        },
        ...(png && "data" in png
          ? [{ type: "image" as const, data: png.data, mimeType: "image/png" }]
          : []),
      ],
    };
  }
  // A Gallery read with render: the figure as an image, the rest as text.
  if (
    name === "gallery_circuits" &&
    !failed &&
    result !== null &&
    typeof result === "object" &&
    "figure" in result &&
    result.figure
  ) {
    const { figure, ...rest } = result as {
      figure: {
        documentId: string;
        mediaType: string;
        data: string;
        byteLength: number;
        sha256: string;
      };
    };
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({
            ...rest,
            figure: {
              documentId: figure.documentId,
              mediaType: figure.mediaType,
              byteLength: figure.byteLength,
              sha256: figure.sha256,
            },
          }),
        },
        {
          type: "image" as const,
          data: figure.data,
          mimeType: figure.mediaType,
        },
      ],
    };
  }
  return textResult(result, failed);
}

function textResult(value: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    ...(isError ? { isError: true } : {}),
  };
}
