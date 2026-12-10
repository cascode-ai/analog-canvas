import type {
  BlockSymbolLayoutAction,
  CellSymbolPinPitch,
} from "@icm/edit-engine";

/** Transient contextual controls; never part of the formal Symbol scene. */
export function CellSymbolLayoutToolbar({
  name,
  selectedTerminalIds,
  hasPins = true,
  pinPitch = 20,
  warnings,
  onPinPitchChange,
  onPreview,
  onApply,
  onDone,
}: {
  name: string;
  selectedTerminalIds: readonly string[];
  hasPins?: boolean;
  pinPitch?: CellSymbolPinPitch;
  warnings: readonly string[];
  onPinPitchChange?: (pitch: CellSymbolPinPitch) => void;
  onPreview: (action: BlockSymbolLayoutAction | null) => void;
  onApply: (action: BlockSymbolLayoutAction) => void;
  onDone: () => void;
}) {
  const actionButton = (
    label: string,
    action: BlockSymbolLayoutAction,
    disabled = !selectedTerminalIds.length,
  ) => (
    <button
      key={label}
      type="button"
      disabled={disabled}
      onPointerEnter={() => onPreview(action)}
      onPointerLeave={() => onPreview(null)}
      onFocus={() => onPreview(action)}
      onBlur={() => onPreview(null)}
      onClick={() => onApply(action)}
    >
      {label}
    </button>
  );
  const packAction: BlockSymbolLayoutAction = {
    kind: "pack-pins",
    pitch: pinPitch,
    ...(selectedTerminalIds.length ? { terminalIds: selectedTerminalIds } : {}),
  };
  return (
    <div
      className="cell-symbol-layout-toolbar"
      role="toolbar"
      aria-label="Cell layout controls"
    >
      <span>
        <strong>{name}</strong> · all callers · {selectedTerminalIds.length}{" "}
        pins
      </span>
      <label>
        Pin pitch{" "}
        <select
          aria-label="Pin pitch"
          value={String(pinPitch)}
          onChange={(event) =>
            onPinPitchChange?.(
              Number(event.currentTarget.value) === 40 ? 40 : 20,
            )
          }
        >
          <option value="20">20</option>
          <option value="40">40</option>
        </select>
      </label>
      {actionButton("Pack pins", packAction, !hasPins)}
      {(["west", "north", "east", "south"] as const).map((side) =>
        actionButton(`Arrange ${side}`, {
          kind: "arrange-pins",
          side,
          terminalIds: selectedTerminalIds,
        }),
      )}
      {actionButton("Equal spacing", {
        kind: "space-pins",
        terminalIds: selectedTerminalIds,
      })}
      <button type="button" onClick={onDone}>
        Done
      </button>
      <small>
        Drag pins: {pinPitch} pitch · Shift/Ctrl: select · arrows: 10 units · W:
        wire · Esc: cancel / done
      </small>
      {warnings.map((warning) => (
        <small key={warning}>{warning}</small>
      ))}
    </div>
  );
}
