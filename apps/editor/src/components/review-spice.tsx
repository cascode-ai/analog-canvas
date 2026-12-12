import { ReviewIcon } from "./review-icon";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useReviewExpansion } from "./review-expand";
import type {
  RowFeedbackPin,
  ReviewNetlistRow,
  LocatedRows,
} from "./review-netlists";

type Section = { start: number; end: number; name: string };

/** Fold only complete definitions. Collapsing lines never renumbers the export. */
function readLines(text: string) {
  const stack: { start: number; name: string }[] = [];
  const sections = new Map<number, Section>();
  const lines = text.split(/\r?\n/u).map((line, index) => {
    const start = /^\s*\.subckt\s+(\S+)/iu.exec(line);
    if (start) stack.push({ start: index, name: start[1]! });
    else if (/^\s*\.ends\b/iu.test(line)) {
      const section = stack.pop();
      if (section) sections.set(section.start, { ...section, end: index });
    }
    const [head = ""] = line.match(/^\s*\S+/u) ?? [];
    const token = head.trimStart();
    if (token.startsWith("*") || token.startsWith("//"))
      return <span className="nl-comment">{line}</span>;
    if (token.startsWith(".") || token.startsWith("+"))
      return (
        <>
          <span className="nl-directive">{head}</span>
          {line.slice(head.length)}
        </>
      );
    return line || " ";
  });
  return { lines, sections };
}

export function ReviewSpice({
  title,
  text,
  side,
  devices,
  draftLine,
  selection,
  pins,
  onPick,
  onFeedback,
}: {
  title: string;
  draftLine: number | undefined;
  text: string;
  side: ReviewNetlistRow["side"];
  devices: ReadonlyMap<number, { name: string }>;
  selection: LocatedRows | null;
  pins: ReadonlyMap<number, readonly RowFeedbackPin[]>;
  onPick: (row: ReviewNetlistRow) => void;
  onFeedback: (id: string) => void;
}) {
  const panel = useRef<HTMLElement>(null);
  const viewport = useRef<HTMLPreElement>(null);
  const { expanded, setExpanded } = useReviewExpansion(panel);
  const [wrap, setWrap] = useState(false);
  const [copyStatus, setCopyStatus] = useState("");
  const [folded, setFolded] = useState(new Set<number>());
  const { lines, sections } = useMemo(() => readLines(text), [text]);
  const top = devices.keys().next().value;
  const selected = selection?.[side]?.line;
  const [jump, setJump] = useState<{ line: number } | null>(null);
  const reveal = (line: number) => {
    setFolded((old) => {
      const next = new Set(old);
      for (const start of old)
        if (start < line && line <= (sections.get(start)?.end ?? -1))
          next.delete(start);
      return next;
    });
    setJump({ line });
  };
  useLayoutEffect(() => {
    if (selected !== undefined) reveal(selected);
  }, [selection, selected, sections]);
  useLayoutEffect(() => {
    if (!jump) return;
    const pre = viewport.current;
    const row = pre?.querySelector<HTMLElement>(
      '[data-line="' + jump.line + '"]',
    );
    if (!pre || !row) return;
    pre.scrollTop +=
      row.getBoundingClientRect().top -
      pre.getBoundingClientRect().top -
      (pre.clientHeight - row.offsetHeight) / 2;
    pre.scrollLeft = 0;
    if (!expanded)
      panel.current?.parentElement?.scrollIntoView({ block: "nearest" });
  }, [jump, expanded]);
  useEffect(() => {
    if (!copyStatus) return;
    const timeout = setTimeout(() => setCopyStatus(""), 1800);
    return () => clearTimeout(timeout);
  }, [copyStatus]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopyStatus("Copied");
    } catch {
      setCopyStatus("Copy failed");
    }
  };
  const rows = [];
  for (let index = 0; index < lines.length; index++) {
    const line = index;
    const section = sections.get(line);
    const collapsed = folded.has(line);
    const device = devices.get(line);
    const on = selected === line;
    rows.push(
      <span
        key={line}
        data-line={line}
        className={
          "nl-line" + (device ? " nl-device-row" : "") + (on ? " on" : "")
        }
      >
        <span className="nl-number">{line + 1}</span>
        {section ? (
          <button
            type="button"
            className="nl-fold"
            aria-label={(collapsed ? "Unfold " : "Fold ") + section.name}
            aria-expanded={!collapsed}
            onClick={() => {
              const next = new Set(folded);
              if (collapsed) next.delete(line);
              else next.add(line);
              setFolded(next);
            }}
          >
            {collapsed ? "▸" : "▾"}
          </button>
        ) : null}
        {device ? (
          <button
            type="button"
            className="nl-device"
            data-draft={line === draftLine ? true : undefined}
            aria-pressed={on}
            onClick={() => {
              setExpanded(false);
              onPick({ side, line });
            }}
          >
            {lines[line]}
          </button>
        ) : (
          <span className="nl-text">
            {lines[line]}
            {collapsed ? " …" : null}
          </span>
        )}
        {pins.get(line)?.map((pin) => (
          <button
            key={pin.id}
            type="button"
            aria-label={"Feedback " + pin.label}
            aria-pressed={pin.on}
            className={"review-row-pin is-" + pin.tone}
            onClick={() => {
              setExpanded(false);
              onFeedback(pin.id);
            }}
          >
            {pin.label}
          </button>
        ))}
      </span>,
    );
    if (collapsed && section) index = section.end;
  }
  return (
    <section ref={panel} className="review-netlist-side" aria-label={title}>
      <div className="review-tools review-spice-tools">
        {top !== undefined ? (
          <button
            type="button"
            aria-label="Top circuit"
            title="Top circuit"
            onClick={() => reveal(top)}
          >
            <ReviewIcon name="top" />
          </button>
        ) : null}
        <button
          type="button"
          aria-label="Wrap"
          title="Wrap"
          onClick={() => setWrap(!wrap)}
          aria-pressed={wrap}
        >
          <ReviewIcon name="wrap" />
        </button>
        <button
          type="button"
          onClick={() => void copy()}
          aria-label="Copy"
          title={copyStatus || "Copy"}
        >
          <ReviewIcon name={copyStatus === "Copied" ? "check" : "copy"} />
        </button>
        <button
          type="button"
          title={expanded ? "Restore SPICE" : "Expand SPICE"}
          aria-label={expanded ? "Restore SPICE" : "Expand SPICE"}
          aria-pressed={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <ReviewIcon name={expanded ? "restore" : "expand"} />
        </button>
      </div>
      {copyStatus && (
        <span className="review-copy-status" role="status">
          {copyStatus}
        </span>
      )}
      <pre
        ref={viewport}
        className={"review-netlist matched" + (wrap ? " wrapped" : "")}
        data-testid={side === "source" ? "netlist-0" : "netlist-1"}
      >
        {rows}
      </pre>
    </section>
  );
}
