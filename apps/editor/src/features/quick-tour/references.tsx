import { SITE_REPOSITORY_URL } from "../../components/site-resource-links";
import { Icon } from "./icon";
import ota from "./5t.svg";
import miller from "./miller.svg";
import plot from "./5T-AC-load.svg?url";
import baseline from "./projects/5t-1pf.icproj.json?url";
import loaded from "./projects/5t-2pf.icproj.json?url";
import transferred from "./projects/miller-1pf.icproj.json?url";

// Each Project retains only the public 5T AC response (TT) folder. The Miller
// copy replaces the DUT as in netlists/sky130-miller-ota, keeping the fixture.
const designs = [
  {
    name: "5T OTA · 1 pF",
    file: "5t-1pf.icproj.json",
    url: baseline,
    image: ota,
    gain: 41.5925,
    mhz: 36.4209,
    run: "78c73fdd-c664-4cc7-80f2-e8c44bddcb2e",
  },
  {
    name: "5T OTA · 2 pF",
    file: "5t-2pf.icproj.json",
    url: loaded,
    image: ota,
    gain: 41.5924,
    mhz: 20.2812,
    run: "7f215ba8-a143-452b-9ccf-2add7aa59873",
  },
  {
    name: "Miller OTA · 1 pF",
    file: "miller-1pf.icproj.json",
    url: transferred,
    image: miller,
    gain: 70.1984,
    mhz: 30.9188,
    run: "671db423-dbe0-428d-af3b-3039442d5a28",
  },
] as const;

const [one, two] = designs;
export const loadStudy = {
  baselineMHz: one.mhz.toFixed(2),
  loadedMHz: two.mhz.toFixed(2),
  gainDb: one.gain.toFixed(2),
  dropPercent: Math.round(100 * (1 - two.mhz / one.mhz)),
};
export function Projects() {
  return (
    <>
      <p>
        Download a project, then choose <b>Open file in new tab</b> in the
        editor.
      </p>
      {designs.map((d) => (
        <a className="file" key={d.file} href={d.url} download={d.file}>
          <img src={d.image} alt="" />
          <span>
            {d.name}
            <small>{d.file}</small>
          </span>
          <Icon name="down" />
        </a>
      ))}
      <p className="note">
        Both designs use the 5T AC Testbench. The Miller Cell retains its
        imported SPICE connections without drawn wires.{" "}
        <a
          href={SITE_REPOSITORY_URL + "/tree/main/netlists/sky130-miller-ota"}
          target="_blank"
          rel="noreferrer"
        >
          Sources and reuse ↗
        </a>
      </p>
      <a className="btn" href="/editor" target="_blank" rel="noreferrer">
        Open editor ↗
      </a>
    </>
  );
}
export function Comparison({ projects }: { projects: () => void }) {
  return (
    <>
      <p className="note">SKY130 TT · 27 °C · 1.8 V · 1 Hz–1 GHz</p>
      <table>
        <thead>
          <tr>
            <th>Design</th>
            <th>Gain at 1 kHz</th>
            <th>First 0 dB ↓</th>
          </tr>
        </thead>
        <tbody>
          {designs.map((d) => (
            <tr key={d.file}>
              <td>{d.name.replace(" OTA", "")}</td>
              <td>{d.gain.toFixed(4)} dB</td>
              <td>{d.mhz.toFixed(4)} MHz</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p>
        Doubling the 5T load lowers the first 0 dB crossing by{" "}
        {loadStudy.dropPercent}%. The Miller OTA uses the same 1 pF test as the
        baseline.
      </p>
      <details>
        <summary>Test conditions and run IDs</summary>
        <small>
          ngspice 46 · VCM 0.9 V · 15 µA bias · AC 1 V · 40 points per decade
        </small>
        {designs.map((d) => (
          <small key={d.file}>
            {d.name} — {d.run}
          </small>
        ))}
      </details>
      <div className="launch">
        <a className="btn" href={plot} download="5T-AC-load.svg">
          Download AC plot ↓
        </a>
        <button className="link" onClick={projects}>
          Get projects
        </button>
      </div>
    </>
  );
}
