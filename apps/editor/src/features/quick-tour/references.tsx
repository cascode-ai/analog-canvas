import { SITE_REPOSITORY_URL } from "../../components/site-resource-links";
import ota from "./5t.svg";
import miller from "./miller.svg";
import { referenceLink } from "./reference-projects";

// Saved AC results of the reference 5T OTA (SKY130 TT, 27 °C, 1.8 V), at its
// 1 pF load and at 2 pF, which the Agent replay narrates.
const baseline = { gain: 41.5925, mhz: 36.4209 };
const loaded = { mhz: 20.2812 };
export const loadStudy = {
  baselineMHz: baseline.mhz.toFixed(2),
  loadedMHz: loaded.mhz.toFixed(2),
  gainDb: baseline.gain.toFixed(2),
  dropPercent: Math.round(100 * (1 - loaded.mhz / baseline.mhz)),
};
const designs = [
  {
    name: "5T OTA",
    detail: "Five-transistor OTA · 1 pF load",
    link: referenceLink("5t-ota"),
    image: ota,
  },
  {
    name: "Miller OTA",
    detail: "Two-stage Miller OTA · 1 pF load",
    link: referenceLink("miller-ota"),
    image: miller,
  },
] as const;
export function Projects() {
  return (
    <>
      <p>
        Each design opens in a new editor tab as an unsaved copy, with its AC
        Testbench ready to run.
      </p>
      <div className="designs">
        {designs.map((d) => (
          <a
            className="design"
            key={d.link}
            href={d.link}
            target="_blank"
            rel="noreferrer"
          >
            <img src={d.image} alt="" />
            <span>
              {d.name} ↗<small>{d.detail}</small>
            </span>
          </a>
        ))}
      </div>
      <p className="note">
        Both designs share the SKY130 AC Testbench. The Miller Cell keeps its
        imported SPICE connections without drawn wires.{" "}
        <a
          href={
            SITE_REPOSITORY_URL +
            "/tree/main/fixtures/netlists/sky130-miller-ota"
          }
          target="_blank"
          rel="noreferrer"
        >
          Sources and reuse ↗
        </a>
      </p>
    </>
  );
}
