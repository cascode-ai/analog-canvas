import { useEffect } from "react";
import { clicks, controls, keybeats, moves, notes, tracks } from "./timeline";
import plot from "./5T-AC-load.svg?url";
import { loadStudy } from "./references";

const captures = import.meta.glob<string>("./frames/*.webp", {
  eager: true,
  import: "default",
  query: "?url",
});
const frame = (key: string) => captures["./frames/" + key + ".webp"];
const ramp = (time: number, start: number, duration: number) =>
  Math.min(1, Math.max(0, (time - start) / duration));
function fade(time: number, start: number, duration = 0.28) {
  const t = ramp(time, start, duration);
  return t * t * (3 - 2 * t);
}

function position(chapter: number, time: number) {
  const path = controls[chapter]!;
  const index = Math.max(
    0,
    path.findLastIndex(([at]) => at <= time),
  );
  const [at, x, y] = path[index]!;
  const next = path[index + 1];
  if (!next) return { x, y };
  const fraction = fade(time, at, next[0] - at);
  return { x: x + (next[1] - x) * fraction, y: y + (next[2] - y) * fraction };
}
type Moment = { chapter: number; time: number };

function Cursor({ chapter, time }: Moment) {
  const { x, y } = position(chapter, time);
  const last = clicks.findLast((at) => at <= time) ?? -1;
  const elapsed = time - last;
  const origin = position(chapter, last);
  return (
    <g opacity={chapter === 1 ? 1 - fade(time, 18.65, 0.4) : 1}>
      {elapsed < 0.45 && (
        <circle
          cx={origin.x}
          cy={origin.y}
          r={13 + 39 * fade(elapsed, 0, 0.45)}
          stroke="#1680ed"
          strokeWidth="3"
          fill="#1485ed13"
          opacity={1 - elapsed / 0.45}
        />
      )}
      <path
        transform={`translate(${x} ${y})`}
        className="cursor"
        d="M0 0L3 39L13 29L22 47L30 43L21 25L36 24Z"
        fill="#14223b"
        stroke="#fff"
        strokeLinejoin="round"
        strokeWidth="3.5"
      />
    </g>
  );
}

function Design({ time }: { time: number }) {
  const moving = moves.find(({ start, end }) => time >= start && time < end);
  const key = keybeats.find(([start, end]) => time >= start && time < end)?.[2];
  const { x, y } = position(0, time);
  return (
    <>
      <clipPath id="placed">
        <rect width="824" height="920" />
      </clipPath>
      {moving && (
        <svg
          x={x - 59}
          y={y - 43}
          width="118"
          height="86"
          viewBox={`${moving.x - 59} ${moving.y - 43} 118 86`}
          overflow="hidden"
          opacity={fade(time, moving.start, 0.07)}
        >
          <image width="1410" height="920" href={frame(moving.frame)} />
        </svg>
      )}
      {key && (
        <g>
          <rect
            x="557"
            y="779"
            width="296"
            height="70"
            rx="14"
            fill="#14202ef2"
          />
          <text
            x="705"
            y="824"
            fontSize="29"
            fill="white"
            fontWeight="600"
            textAnchor="middle"
          >
            {key}
          </text>
        </g>
      )}
    </>
  );
}

const jobs: [number, number, string][] = [
  [23.32, 24.38, "Read the 1 pF baseline"],
  [24.38, 25.85, "Set CL to 2 pF and save"],
  [26, 28.28, "Run AC · 1 Hz to 1 GHz"],
  [28.38, 30.31, "Plot both runs"],
];
const message = ["In a copy, set CL to 2 pF.", "Run AC and plot both loads."];

function Check() {
  return (
    <>
      <circle r="14" fill="#5dd39a" />
      <path
        d="M-6 0l4 4 8-9"
        fill="none"
        stroke="#11221f"
        strokeWidth="3.5"
        strokeLinecap="round"
      />
    </>
  );
}
function LocalAgent({ time }: { time: number }) {
  const count = Math.floor(ramp(time, 20.63, 2.51) * message.join("").length);
  const sweep = fade(time, 28.74, 1.54);
  return (
    <g fontSize="26" fill="#f1f4fb">
      <rect x="784" y="50" width="603" height="818" rx="20" fill="#191c21" />
      <text x="823" y="111" fontSize="32" fill="#aaccff">
        ✦
      </text>
      <text x="869" y="111" fontSize="30" fontWeight="640">
        Local Agent
      </text>
      <text x="1064" y="109" fontSize="23" fill="#b2bdcb">
        / replay
      </text>
      <circle
        cx="1274"
        cy="100"
        r="8"
        fill={time >= 19.55 ? "#50da92" : "#777e88"}
      />
      <text x="1350" y="108" fontSize="23" textAnchor="end" fill="#b2bdcb">
        MCP
      </text>
      <path d="M784 144h603" stroke="#353841" strokeWidth="2" />
      <g opacity={fade(time, 18.5)}>
        <rect x="863" y="174" width="492" height="63" rx="14" fill="#2a3039" />
        <text x="890" y="214" fontSize="25" fill="#c4ccd6">
          Private pairing message hidden
        </text>
      </g>
      <g transform="translate(833 282)" opacity={fade(time, 19.55)}>
        <Check />
        <text x="29" y="9" fontSize="27" fill="#c3d2de">
          Connected to SKY130 5T OTA
        </text>
      </g>
      <g opacity={fade(time, 20.62)}>
        <rect x="856" y="332" width="499" height="112" rx="14" fill="#303642" />
        {message.map((line, i) => {
          const length = count - (i ? message[0]!.length : 0);
          return (
            <text key={line} x="884" y={377 + i * 39} fontSize="28">
              {line.slice(0, Math.max(0, length))}
              {length >= 0 && length < line.length ? "▏" : ""}
            </text>
          );
        })}
      </g>
      {jobs.map(([start, end, title], i) => (
        <g
          key={title}
          transform={`translate(834 ${504 + i * 55})`}
          opacity={fade(time, start)}
        >
          {time >= end ? (
            <Check />
          ) : (
            <circle
              r="11"
              fill="none"
              stroke="#9ecbff"
              strokeWidth="4"
              strokeDasharray="47 24"
              transform={`rotate(${(time - start) * 310})`}
            />
          )}
          <text x="30" y="9">
            {title}
          </text>
        </g>
      ))}
      <g opacity={fade(time, 30.74, 0.45)}>
        <text x="822" y="744" fontSize="30" fontWeight="610">
          The 0 dB crossing fell {loadStudy.dropPercent}%.
        </text>
        <text x="822" y="788" fill="#c9d3df">
          Gain stayed near {loadStudy.gainDb} dB
        </text>
        <text x="822" y="824" fill="#c9d3df">
          at 1 kHz for both loads.
        </text>
      </g>
      <g opacity={fade(time, 28.39, 0.38)}>
        <rect x="22" y="50" width="737" height="818" rx="20" fill="white" />
        <text x="77" y="104" fontSize="23" fill="#55697f">
          Agent output / 5T-AC-load.svg
        </text>
        <image href={plot} x="35" y="105" width="707" height="690" />
        <rect
          x={109 + sweep * 587}
          y="253"
          width={(1 - sweep) * 587}
          height="324"
          fill="white"
        />
      </g>
    </g>
  );
}

export function Scene({ chapter, time }: Moment) {
  const track = tracks[chapter]!;
  const index = track.findLastIndex(([at]) => at <= time);
  const [at, key, duration] = track[index]!;
  const opacity = duration ? fade(time, at, duration) : 1;
  // Keep the next few full-resolution captures decoded across cuts.
  useEffect(() => {
    const upcoming = track
      .slice(index)
      .concat(tracks[chapter + 1] ?? [])
      .slice(0, 6)
      .map(([, name]) => name);
    const ghosts = moves
      .filter(({ start, end }) => at < end && at >= start - 4)
      .map((move) => move.frame);
    const images = [...upcoming, ...ghosts].map((name) => {
      const image = new Image();
      image.src = frame(name)!;
      void image.decode().catch(() => {
        /* The SVG image can still load on demand. */
      });
      return image;
    });
    return () => {
      images.length = 0;
    };
  }, [at, chapter, index, track]);
  const previous = track[index - 1];
  const background = (
    <>
      {previous && (opacity < 1 || key === "a8") && (
        <image
          key={previous[1]}
          href={frame(previous[1])}
          width="1410"
          height="920"
        />
      )}
      <image
        key={key}
        href={frame(key)}
        width="1410"
        height="920"
        opacity={opacity}
        clipPath={key === "a8" ? "url(#placed)" : undefined}
      />
    </>
  );
  const cursor = <Cursor chapter={chapter} time={time} />;
  return (
    <svg viewBox="0 0 1410 920" className="scene" aria-hidden="true">
      {chapter === 1 ? (
        <>
          <rect width="1410" height="920" fill="#efefed" />
          <rect x="22" y="50" width="737" height="818" rx="20" fill="white" />
          <svg
            x="22"
            y="85"
            width="737"
            height="748"
            viewBox="355 0 906 920"
            overflow="hidden"
          >
            {background}
            {time >= 17.18 && time < 19.46 && (
              <text
                x="704"
                y="479"
                fontSize="25"
                fill="#506178"
                textAnchor="middle"
              >
                Private message hidden
              </text>
            )}
            <rect
              x="1100"
              y="598"
              rx="15"
              width="150"
              height="126"
              fill="#007aff0c"
              stroke="#0072de"
              strokeWidth="4"
              opacity={fade(time, 23.92, 0.33) * (1 - fade(time, 26.4, 0.6))}
            />
            {cursor}
          </svg>
          <LocalAgent time={time} />
        </>
      ) : (
        <>
          {background}
          {chapter === 0 && <Design time={time} />}
          {notes.map(
            ([start, end, x, y, width, label, first, second]) =>
              time >= start &&
              time < end && (
                <g
                  key={label}
                  transform={`translate(${x} ${y})`}
                  opacity={
                    fade(time, start, 0.2) * (1 - fade(time, end - 0.15, 0.15))
                  }
                >
                  <rect width={width} height="168" rx="17" fill="#16212ef5" />
                  <text
                    x="24"
                    y="41"
                    fontSize="23"
                    fill="#95caff"
                    fontWeight="600"
                  >
                    {label}
                  </text>
                  <text
                    x="24"
                    y="92"
                    fontSize="29"
                    fill="white"
                    fontWeight="560"
                  >
                    {first}
                  </text>
                  <text x="24" y="132" fontSize="27" fill="#ecf3ff">
                    {second}
                  </text>
                </g>
              ),
          )}
          {cursor}
        </>
      )}
    </svg>
  );
}
