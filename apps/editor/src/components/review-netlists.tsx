import { useEffect, useMemo, useRef, useState } from "react";

import { matchDevices, netlistDevices } from "../netlist-match";

/** A netlist as it loads: its text, or why there is none. */
interface LoadedNetlist {
  text: string | null;
  /** False when `text` is a message rather than a netlist. */
  ok: boolean;
  failed?: true;
  /** Each device's first line and its instance in our drawing (ours only). */
  places?: { line: number; instanceId: string }[];
  /** Our drawing's Project Code, for the layout checks (ours only). */
  project?: string;
}

const LOADING_NETLIST: LoadedNetlist = { text: null, ok: false };
const FAILED_NETLIST: LoadedNetlist = {
  text: "The netlist could not be loaded.",
  ok: false,
  failed: true,
};

/** Load one side's SPICE netlist for the selected drawing. */
export function useNetlistText(
  url: string | null,
  read: (payload: {
    sourceNetlist?: string;
    netlist?: {
      text?: string;
      instances?: { line: number; instanceId: string }[];
    } | null;
  }) => string | undefined,
  empty: string,
  fetchLike: typeof fetch,
  expectedRevision?: string,
) {
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{
    url: string;
    attempt: number;
    netlist: LoadedNetlist;
  } | null>(null);
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    const { signal } = controller;
    void fetchLike(url, { credentials: "same-origin", priority: "low", signal })
      .then(async (response): Promise<LoadedNetlist> => {
        if (response.status === 429)
          return {
            text: "Today's circuit opens are used up; the netlist returns tomorrow.",
            ok: false,
            failed: true,
          };
        if (!response.ok) return FAILED_NETLIST;
        const payload = (await response.json()) as Parameters<
          typeof read
        >[0] & {
          projectText?: unknown;
          entry?: { previewRevision?: string };
        };
        const actualRevision = payload.entry?.previewRevision;
        if (
          expectedRevision &&
          actualRevision &&
          actualRevision !== expectedRevision
        )
          return {
            ...FAILED_NETLIST,
            text: "The netlist belongs to a different version.",
          };
        const raw = read(payload) ?? "";
        const text = raw.trim();
        if (!text) return { text: empty, ok: false };
        // Places count lines of the untrimmed text.
        const lead =
          raw.slice(0, raw.length - raw.trimStart().length).split("\n").length -
          1;
        const places = payload.netlist?.instances?.map((place) => ({
          instanceId: place.instanceId,
          line: place.line - lead,
        }));
        return {
          text,
          ok: true,
          ...(places ? { places } : {}),
          ...(typeof payload.projectText === "string"
            ? { project: payload.projectText }
            : {}),
        };
      })
      .catch(() => FAILED_NETLIST)
      .then((netlist) => {
        if (!signal.aborted) setLoaded({ url, attempt, netlist });
      });
    return () => controller.abort();
    // `read` and `empty` belong to the caller's one call site per side.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, expectedRevision, attempt, fetchLike]);
  return {
    netlist:
      loaded?.url === url && loaded.attempt === attempt
        ? loaded.netlist
        : LOADING_NETLIST,
    retry: () => setAttempt((previous) => previous + 1),
  };
}

type Side = 0 | 1;

/**
 * The two netlists in full, side by side. Choosing a device's line lights
 * it, and with both netlists in hand its counterpart on the other side,
 * matched by what the devices connect to (their names differ). `onLight`
 * hears the instance of our drawing that is lit, found as the editor's
 * Project Code finds it, to light it in the picture too.
 */
export function NetlistPair({
  theirs,
  ours,
  retry,
  onLight,
  pick = null,
  pins,
}: {
  theirs: LoadedNetlist | null;
  ours: LoadedNetlist;
  retry: (side: Side) => void;
  /**
   * The instance lit in our drawing, its device's name in our netlist, and
   * whether the reader chose it here (else a `pick` lit it).
   */
  onLight?: (
    instanceId: string | null,
    name: string | null,
    chosen: boolean,
  ) => void;
  /** A device picked on the drawing: its line lights, and scrolls into view. */
  pick?: string | null;
  /** Feedback numbers on a device, by its instance, shown at its line's end. */
  pins?: ReadonlyMap<string, { label: number; tone: string; on: boolean }[]>;
}) {
  const sides = [theirs, ours] as const;
  const devices = useMemo(
    () =>
      sides.map((side) =>
        side?.ok && side.text ? netlistDevices(side.text) : [],
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [theirs?.text, ours.text],
  );
  const pairs = useMemo(() => {
    if (!devices[0]!.length || !devices[1]!.length) return null;
    const forward = matchDevices(devices[0]!, devices[1]!);
    return [
      forward,
      new Map([...forward].map(([left, right]) => [right, left])),
    ] as const;
  }, [devices]);
  const [selected, setSelected] = useState<{ side: Side; name: string } | null>(
    null,
  );
  useEffect(() => setSelected(null), [theirs?.text, ours.text]);
  const counterpart =
    selected && pairs ? pairs[selected.side].get(selected.name) : undefined;
  const oursLit = selected
    ? selected.side === 1
      ? selected.name
      : (counterpart ?? null)
    : null;
  const instanceOfLine = useMemo(
    () =>
      new Map(
        (ours.places ?? []).map((place) => [place.line, place.instanceId]),
      ),
    [ours.places],
  );
  const litLine = oursLit
    ? devices[1]!.find((device) => device.name === oursLit)?.line
    : undefined;
  const litInstance =
    litLine === undefined ? null : (instanceOfLine.get(litLine) ?? null);
  // Set by a click on a line, cleared by a pick: who lit what is reported.
  const chosen = useRef(false);
  useEffect(() => {
    onLight?.(litInstance, litInstance ? oursLit : null, chosen.current);
    chosen.current = false;
  }, [litInstance, oursLit, onLight]);
  const lines = useRef(new Map<string, HTMLElement>());
  useEffect(() => {
    if (!selected || !counterpart) return;
    lines.current
      .get(`${1 - selected.side}:${counterpart}`)
      ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [selected, counterpart]);
  // From the drawing to the netlist: a picked device lights its own line.
  useEffect(() => {
    chosen.current = false;
    if (pick === litInstance) return;
    const line = (ours.places ?? []).find(
      (place) => place.instanceId === pick,
    )?.line;
    const device =
      line === undefined
        ? undefined
        : devices[1]!.find((each) => each.line === line);
    setSelected(device ? { side: 1, name: device.name } : null);
    if (device)
      lines.current
        .get(`1:${device.name}`)
        ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    // Only a new pick moves the selection; the lines it lights report back.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pick, devices]);

  const render = (side: Side) => {
    const loaded = sides[side];
    if (!loaded) return <div />;
    if (loaded.text === null)
      return <pre className="review-netlist">Loading the netlist…</pre>;
    if (loaded.failed)
      return (
        <div className="review-netlist review-netlist-failed">
          <div role="status">{loaded.text}</div>
          <button
            type="button"
            aria-label={
              side === 0 ? "Retry source netlist" : "Retry Canvas netlist"
            }
            onClick={() => retry(side)}
          >
            Retry
          </button>
        </div>
      );
    if (!loaded.ok || !devices[side]!.length)
      return <pre className="review-netlist">{loaded.text}</pre>;
    const byLine = new Map(
      devices[side]!.map((device) => [device.line, device]),
    );
    return (
      <pre className="review-netlist matched" data-testid={`netlist-${side}`}>
        {loaded.text.split("\n").map((line, index) => {
          const device = byLine.get(index);
          if (!device)
            return (
              <span key={index} className="nl-line">
                {line || " "}
              </span>
            );
          const on =
            (selected?.side === side && selected.name === device.name) ||
            (selected?.side !== side && counterpart === device.name);
          const instance = side === 1 ? instanceOfLine.get(index) : undefined;
          const numbers = instance ? pins?.get(instance) : undefined;
          return (
            <span
              key={index}
              ref={(element) => {
                if (element)
                  lines.current.set(`${side}:${device.name}`, element);
              }}
              className={`nl-line nl-device${on ? " on" : ""}`}
              role="button"
              tabIndex={0}
              aria-pressed={on}
              onClick={() => {
                chosen.current = true;
                setSelected((current) =>
                  current?.side === side && current.name === device.name
                    ? null
                    : { side, name: device.name },
                );
              }}
            >
              {line}
              {numbers?.map((pin) => (
                <b
                  key={pin.label}
                  className={`review-row-pin is-${pin.tone}${pin.on ? " on" : ""}`}
                >
                  {pin.label}
                </b>
              ))}
            </span>
          );
        })}
      </pre>
    );
  };

  return (
    <>
      {render(0)}
      {render(1)}
      {pairs ? (
        <p className="review-netlist-pairing" data-testid="netlist-pairing">
          {selected
            ? counterpart
              ? `${selected.side === 0 ? selected.name : counterpart} in the dataset is ${
                  selected.side === 0 ? counterpart : selected.name
                } in ours.`
              : `${selected.name} has no counterpart on the other side.`
            : "Click a device's line to light it, its counterpart and its place in our drawing."}
        </p>
      ) : null}
    </>
  );
}
