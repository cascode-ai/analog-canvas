import type {
  MosOperatingRegion,
  OperatingPointOverlaySnapshot,
} from "../features/simulation/operating-point-overlay";

function pillWidth(text: string): number {
  return Math.max(36, Math.round(text.length * 5.4 + 10));
}

function regionPalette(region: MosOperatingRegion | undefined): {
  fill: string;
  stroke: string;
  text: string;
} {
  if (region === "saturation") {
    return { fill: "#ecfdf5", stroke: "#059669", text: "#065f46" };
  }
  if (region === "triode") {
    return { fill: "#fffbeb", stroke: "#d97706", text: "#92400e" };
  }
  if (region === "cut-off") {
    return { fill: "#fef2f2", stroke: "#dc2626", text: "#991b1b" };
  }
  return { fill: "#f8fafc", stroke: "#475569", text: "#1e293b" };
}

/**
 * Ephemeral on-canvas DC operating-point (`.op`) back-annotation layer.
 * Renders node voltages and device operating metrics without mutating the schematic.
 */
export function OperatingPointCanvasOverlay({
  overlay,
  activeDocumentId,
}: {
  readonly overlay: OperatingPointOverlaySnapshot | null | undefined;
  readonly activeDocumentId: string;
}) {
  if (!overlay || overlay.documentId !== activeDocumentId) return null;
  if (overlay.nets.length === 0 && overlay.devices.length === 0) return null;

  return (
    <g
      data-testid="operating-point-overlay"
      data-run-id={overlay.runId}
      data-stale={overlay.stale ? "true" : "false"}
      className="operating-point-overlay"
      pointerEvents="none"
      opacity={overlay.stale ? 0.72 : 1}
    >
      {overlay.nets.map((badge) => {
        const w = pillWidth(badge.voltageText);
        const h = 15;
        const x = badge.anchor.x - w / 2;
        const y = badge.anchor.y - h - 4;
        return (
          <g
            key={`op-net-${badge.netId}`}
            data-testid={`op-net-badge-${badge.netId}`}
          >
            <title>{`${badge.label}: ${badge.voltageText}`}</title>
            <rect
              x={x}
              y={y}
              width={w}
              height={h}
              rx={3.5}
              fill="#eff6ff"
              stroke="#2563eb"
              strokeWidth={0.9}
              strokeDasharray={overlay.stale ? "2.5 1.5" : undefined}
            />
            <text
              x={badge.anchor.x}
              y={y + 10.5}
              textAnchor="middle"
              fill="#1e40af"
              fontSize="9"
              fontWeight="600"
              fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
            >
              {badge.voltageText}
            </text>
          </g>
        );
      })}
      {overlay.devices.map((badge) => {
        const palette = regionPalette(badge.region);
        const hasSecondLine = Boolean(badge.secondaryText);
        const w = Math.max(
          pillWidth(badge.summaryText),
          badge.secondaryText ? pillWidth(badge.secondaryText) : 0,
        );
        const h = hasSecondLine ? 26 : 15;
        const x = badge.anchor.x;
        const y = badge.anchor.y;
        return (
          <g
            key={`op-dev-${badge.instanceId}`}
            data-testid={`op-device-badge-${badge.instanceId}`}
            data-region={badge.region ?? "none"}
          >
            <title>{`${badge.reference}: ${badge.details.join(", ")}`}</title>
            <rect
              x={x}
              y={y}
              width={w}
              height={h}
              rx={3.5}
              fill={palette.fill}
              stroke={palette.stroke}
              strokeWidth={0.9}
              strokeDasharray={overlay.stale ? "2.5 1.5" : undefined}
            />
            <text
              x={x + 5}
              y={y + 10.5}
              fill={palette.text}
              fontSize="8.8"
              fontWeight="600"
              fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
            >
              {badge.summaryText}
            </text>
            {badge.secondaryText ? (
              <text
                x={x + 5}
                y={y + 21.5}
                fill={palette.text}
                fontSize="8"
                fontWeight="500"
                opacity={0.9}
                fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
              >
                {badge.secondaryText}
              </text>
            ) : null}
          </g>
        );
      })}
    </g>
  );
}
