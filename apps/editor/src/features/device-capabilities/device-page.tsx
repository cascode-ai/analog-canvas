import { useState } from "react";
import matrix from "../../../../../config/pdk-matrix.generated.json";
import { usePageTitle } from "../../app/use-page-title";
import { GalleryChrome } from "../../components/gallery-chrome";
import "../../styles/gallery-entry.css";
import "./device-page.css";

type Release = (typeof matrix.processes)[number];
type Device = Release["masters"][number];

function Evidence({ device, release }: { device: Device; release: Release }) {
  const { dependency } = release;
  const selectable = device.bindings.filter(
    (b) => b.drawing === "selectable" && b.structuralExport === "registered",
  );
  const binding = selectable[0];
  return (
    <section className="device-evidence">
      <strong>{device.reason}</strong>
      {device.classification === "bound" &&
      binding &&
      selectable.length === 1 ? (
        <p>
          <a
            target="_blank"
            rel="noopener"
            href={
              "/editor?" +
              new URLSearchParams({
                new: "1",
                process: release.id,
                release: release.packageSha256,
                binding: binding.id,
                master: device.master,
              })
            }
          >
            Place in new circuit
          </a>{" "}
          · Review {binding.symbol} before placing. Simulation evidence is
          unchanged.
        </p>
      ) : (
        <p>
          Placement unavailable ·{" "}
          {selectable.length > 1
            ? "Ambiguous drawings"
            : device.bindings.some((b) => b.drawing === "legacy")
              ? "Legacy drawing only"
              : device.classification}
        </p>
      )}
      {device.missingOsdi.length > 0 && (
        <p>Missing modules · {device.missingOsdi.join(", ")}</p>
      )}
      {device.bindings.map((b) => (
        <p key={b.id}>
          <code>{b.id}</code> {b.symbol} ({b.drawing}) · {b.invocation} ·{" "}
          {b.structuralExport}
          <br />
          Pins in call order · {b.terminals.map((t) => t.pin).join(" → ")} ·
          Native interface {b.interface}
        </p>
      ))}
      {device.observations.map((o) => (
        <div key={o.fixture}>
          <h3>
            Measured agreement · {o.binding} · {o.corner} · {o.analysis}
          </h3>
          <p>
            {o.conditions} {o.comparison}
          </p>
          {o.calls.map((call) => (
            <code key={call}>{call}</code>
          ))}
          {Object.entries(o.measuredA).map(([name, current]) => (
            <p key={name}>
              {name} = {current} A · Expected{" "}
              {o.expectedA[name as keyof typeof o.expectedA]} A · Absolute
              tolerance {o.toleranceA} A
            </p>
          ))}
          <p>Independent deck · {o.referenceDeck}</p>
          <code>{o.check}</code>
          <code>{o.reproduce}</code>
        </div>
      ))}
      {device.replays.map((sample) => (
        <div key={sample.id}>
          <h3>
            {sample.path === "prepared"
              ? "Prepare · host and browser WASM"
              : "Raw Worker only · Prepare refused"}{" "}
            · {sample.section} · {sample.temperature} °C
          </h3>
          <code>{sample.call}</code>
          <p>
            {sample.analysis} · {sample.probe} · {sample.stimulus}
          </p>
          {sample.native.map((value, i) => (
            <p key={i}>
              {sample.native.length === 2
                ? i === 0
                  ? "Real · "
                  : "Imaginary · "
                : ""}
              Host {value} A · WASM {sample.browser[i]} A
            </p>
          ))}
          <p>
            Allowed error · {sample.absolute} A + {sample.relative} × |host
            current|
          </p>
          <details>
            <summary>Reproduce {sample.id}</summary>
            <p>
              {sample.binding} · Interface SHA-256 {sample.interfaceSha256}
            </p>
            <code>Import · {sample.source}</code>
            {sample.path === "export-only" && (
              <p>Raw netlist adds Vreturn VSS 0 0.</p>
            )}
            <p>Independent host deck</p>
            <code style={{ whiteSpace: "pre-wrap" }}>{sample.deck}</code>
            <a href={release.replaySource.reproduction}>
              Host setup and replay instructions
            </a>
            <code>SDK · {release.replaySource.sdk}</code>
            <code>
              Host ngspice 46 SHA-256 ·{" "}
              {release.replaySource.host.ngspice46Sha256}
            </code>
            {Object.entries(release.replaySource.host.osdi).map(
              ([file, hash]) => (
                <code key={file}>
                  {file} · {hash}
                </code>
              ),
            )}
            <code>WASM environment · {release.replaySource.fingerprint}</code>
            <code>pnpm test:local device-replay.test.ts -t {sample.id}</code>
          </details>
        </div>
      ))}
      <h3>Browser references · {device.references.length}</h3>
      {device.references.map((ref) => (
        <p key={ref.fixture}>
          <code>{ref.fixture}</code>
          {ref.corners.join(", ")} · {ref.analyses.join(", ")} ·{" "}
          {ref.conditions} {ref.tolerance}
        </p>
      ))}
      <details>
        <summary>Model, engine and package identity</summary>
        <p>
          {release.libraryId} · {dependency.profileId} · {dependency.simulator}{" "}
          · {dependency.platform}
        </p>
        <code>Package SHA-256 · {release.packageSha256}</code>
        <code>Upstream · {release.revision}</code>
        <code>
          {dependency.id} · {dependency.sha256}
        </code>
        <code>Browser models · {dependency.browserModelSha256}</code>
        <code>Engine · {dependency.binarySha256}</code>
        <code>Startup · {release.startupSha256}</code>
        <code>References · {release.referencesSha256}</code>
        <p>Declarations · {device.implementation.join(", ") || "None"}</p>
        <p>Loaded sections · {device.loadedSections.join(", ") || "None"}</p>
      </details>
      <a href={"/devices?master=" + encodeURIComponent(device.master)}>
        Link to this master
      </a>
    </section>
  );
}

export default function DevicePage() {
  usePageTitle("Device capabilities");
  const linkedMaster = new URLSearchParams(location.search).get("master");
  const [search, setSearch] = useState<string | null>(null);
  const [processId, setProcessId] = useState("");
  const query = (search ?? "").trim().toLowerCase();
  const matches = matrix.processes.flatMap((release) =>
    release.masters
      .filter((device) => {
        if (processId && processId !== release.id) return false;
        if (search === null && linkedMaster !== null)
          return device.master.toLowerCase() === linkedMaster.toLowerCase();
        return [
          release.label,
          release.libraryId,
          device.master,
          device.classification,
          ...device.bindings.flatMap((b) => [b.id, b.symbol]),
        ].some((s) => s.toLowerCase().includes(query));
      })
      .map((device) => ({ release, device })),
  );
  return (
    <main className="review-shell">
      <GalleryChrome subtitle="Devices" />
      <article className="page-body device-page">
        <h1>Device capabilities</h1>
        <p>
          Check a device before drawing or simulating it. A registered netlist
          call can lack a model. Only measured cases establish agreement under
          the listed conditions.
        </p>
        <div className="device-filters">
          <input
            type="search"
            aria-label="Find a device"
            placeholder="Search master, symbol or binding"
            value={search ?? linkedMaster ?? ""}
            onChange={(e) => {
              if (linkedMaster !== null)
                history.replaceState(history.state, "", location.pathname);
              setSearch(e.target.value);
            }}
          />
          <select
            aria-label="Process"
            value={processId}
            onChange={(e) => setProcessId(e.target.value)}
          >
            <option value="">All processes</option>
            {matrix.processes.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label} · {p.packageVersion}
              </option>
            ))}
          </select>
          <span role="status">
            {matches.length} {matches.length === 1 ? "master" : "masters"}
          </span>
        </div>
        {!matches.length ? (
          <p>No matching devices.</p>
        ) : (
          <>
            <div className="device-line device-head">
              <span>Master / Release</span>
              <span>Drawing</span>
              <span>Netlist</span>
              <span>Browser run</span>
              <span>Agreement</span>
            </div>
            {matches.map(({ release, device }) => (
              <details
                className="device-row"
                key={release.id + "/" + device.master}
              >
                <summary className="device-line">
                  <span>
                    <b>{device.master}</b>
                    <small>
                      {release.label} · {release.packageVersion}
                    </small>
                  </span>
                  <span data-label="Drawing">
                    {device.bindings.length
                      ? device.bindings.map((b) => b.drawing).join(" + ")
                      : device.classification}
                  </span>
                  <span data-label="Netlist">
                    {device.bindings[0]?.structuralExport ?? "unavailable"}
                  </span>
                  <span data-label="Browser run">{device.execution}</span>
                  <span
                    data-label="Agreement"
                    data-qualified={device.agreement === "qualified"}
                  >
                    {device.agreement}
                  </span>
                </summary>
                <Evidence release={release} device={device} />
              </details>
            ))}
          </>
        )}
      </article>
    </main>
  );
}
