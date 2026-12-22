import { useEffect, useRef } from "react";

export interface NetlistEntryChoice {
  entries: readonly string[];
  choose(entry: string | null): void;
}

/** Which of several chosen netlists is the circuit to import. */
export function NetlistEntryDialog({ entries, choose }: NetlistEntryChoice) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
    return () => ref.current?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className="editor-action-dialog"
      aria-labelledby="netlist-entry-title"
      onCancel={(event) => {
        event.preventDefault();
        choose(null);
      }}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <header className="editor-action-dialog-header">
        <h2 id="netlist-entry-title">Choose the netlist to import</h2>
      </header>
      <div className="editor-action-dialog-body netlist-entry-choices">
        <p>None of these is included by another chosen file.</p>
        {entries.map((entry) => (
          <button key={entry} type="button" onClick={() => choose(entry)}>
            {entry}
          </button>
        ))}
      </div>
      <footer className="editor-action-dialog-actions">
        <button type="button" onClick={() => choose(null)}>
          Cancel
        </button>
      </footer>
    </dialog>
  );
}
