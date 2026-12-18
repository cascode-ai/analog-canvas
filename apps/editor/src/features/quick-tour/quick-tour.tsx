import "./quick-tour.css";
import ota from "./5t.svg";
import { Fragment, useEffect, useRef, useState } from "react";
import { usePageTitle } from "../../app/use-page-title";
import { Icon } from "./icon";
import { Scene } from "./scene";
import { chapters, cues } from "./timeline";
import { Resources, Dialog, Discord, type Panel } from "./resources";

const end = 50;
function stamp(time: number) {
  return "0:" + String(Math.floor(time)).padStart(2, "0");
}
const actions = chapters.flatMap((c) => c.beats.map(([start]) => start));
const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
function initialTime() {
  const params = new URLSearchParams(location.search);
  const value = params.has("t")
    ? Number(params.get("t"))
    : chapters[Number(params.get("chapter")) - 1]?.start;
  return value !== undefined && Number.isFinite(value)
    ? Math.min(end, Math.max(0, value))
    : 0;
}

export default function QuickTour() {
  usePageTitle("Quick tour");
  const [time, setTime] = useState(initialTime);
  const [playing, setPlaying] = useState(
    () =>
      time < end &&
      !reduced() &&
      new URLSearchParams(location.search).get("paused") !== "1",
  );
  const [speed, setSpeed] = useState(1);
  const [skipped, setSkipped] = useState(false);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [expanded, setExpanded] = useState(false);
  const watch = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
  const index = chapters.findLastIndex((c) => time >= c.start);
  const chapter = chapters[index]!;
  const next = chapters[index + 1];
  const finished = time >= end;
  const running = playing && !finished;
  const clock = stamp(time) + " / " + stamp(end);
  const active = chapter.beats.findLast(([start]) => time >= start);
  const cue = cues.findLast(([at]) => time >= at)![1];

  function seek(to: number, play = running) {
    setTime(Math.max(0, Math.min(to, end)));
    setPlaying(play && to < end);
  }
  function jump(to: number) {
    setSkipped(false);
    seek(to, running || !reduced());
    surface.current?.scrollTo(0, 0);
  }
  function toggle() {
    seek(finished ? 0 : time, !running);
  }
  function skip() {
    setPlaying(false);
    setSkipped(true);
    surface.current?.scrollTo(0, 0);
  }
  function open(key: Panel) {
    setPlaying(false);
    setPanel(key);
  }
  async function zoom() {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
      return;
    }
    if (expanded) {
      setExpanded(false);
      return;
    }
    try {
      await watch.current!.requestFullscreen();
    } catch {
      setExpanded(true);
    }
  }

  useEffect(() => {
    if (!running) return;
    let last = performance.now(),
      handle: number;
    function tick(now: number) {
      const seconds = Math.min(Math.max(0, now - last) / 1000, 0.25);
      last = now;
      setTime((t) => Math.min(end, t + seconds * speed));
      handle = requestAnimationFrame(tick);
    }
    handle = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(handle);
  }, [running, speed]);

  useEffect(() => {
    function hidden() {
      if (document.hidden) setPlaying(false);
    }
    function fullscreen() {
      setExpanded(!!document.fullscreenElement);
    }
    document.addEventListener("visibilitychange", hidden);
    document.addEventListener("fullscreenchange", fullscreen);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      document.removeEventListener("fullscreenchange", fullscreen);
    };
  }, []);
  useEffect(() => {
    function keyboard(event: KeyboardEvent) {
      if (
        skipped ||
        panel ||
        event.ctrlKey ||
        event.altKey ||
        event.metaKey ||
        !(event.target instanceof Element) ||
        event.target.closest("input,select,textarea,[contenteditable]")
      )
        return;
      if (event.key === "Escape") setExpanded(false);
      if (event.code === "Space" && !event.target.closest("button,a")) {
        event.preventDefault();
        toggle();
      }
      if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
        event.preventDefault();
        seek(time + (event.key === "ArrowRight" ? 3 : -3));
      }
      if (event.key.toLowerCase() === "f") void zoom();
      if (["1", "2", "3"].includes(event.key))
        jump(chapters[Number(event.key) - 1]!.start);
    }
    document.addEventListener("keydown", keyboard);
    return () => document.removeEventListener("keydown", keyboard);
  });
  function release() {
    if (dragging.current) setPlaying(true);
    dragging.current = false;
  }

  return (
    <div
      ref={surface}
      className="quick-tour"
      onClick={(event) => {
        if (event.target instanceof Element && event.target.closest("a"))
          setPlaying(false);
      }}
    >
      <header>
        <div className="row">
          <a className="brand" href="/">
            <img alt="" src="/icon.svg" />
            Analog Canvas
          </a>
          <span className="crumb">Quick tour</span>
        </div>
        <div className="row">
          <a href="/">Gallery</a>
          <Discord />
        </div>
      </header>
      <main>
        {skipped ? (
          <section className="desk">
            <article>
              <h1>Choose a starting point.</h1>
              <div className="launch">
                <button
                  className="btn"
                  onClick={() => {
                    setSkipped(false);
                    seek(finished ? 0 : time, true);
                  }}
                >
                  {finished || time === 0
                    ? "Replay tour"
                    : "Resume · " + stamp(time)}
                </button>
              </div>
              <button onClick={() => open("files")}>
                <img
                  src={ota}
                  style={{ maxWidth: "100%", height: 220 }}
                  alt="Five-transistor OTA"
                />
              </button>
            </article>
            <article>
              <Resources open={open} detailed />
            </article>
          </section>
        ) : (
          <>
            <nav aria-label="Tour chapters">
              <div className="steps">
                {chapters.map((c, i) => (
                  <Fragment key={c.title}>
                    {i > 0 && <i />}
                    <button
                      aria-current={index === i ? "step" : undefined}
                      onClick={() => jump(c.start)}
                    >
                      <b>{i + 1}</b> {c.title}
                    </button>
                  </Fragment>
                ))}
              </div>
              <button className="quiet" onClick={skip}>
                Skip tour <Icon name="arrow" />
              </button>
            </nav>
            <section className="story">
              <div ref={watch} className={expanded ? "watch expand" : "watch"}>
                <button
                  className="frame"
                  aria-label="Play or pause the demonstration"
                  onClick={toggle}
                >
                  <Scene chapter={index} time={time} />
                </button>
                <div className="controls">
                  <div className="caption">{cue}</div>
                  <div className="timeline">
                    <div
                      className="track"
                      style={
                        {
                          "--pc": (time / end) * 100 + "%",
                        } as React.CSSProperties
                      }
                    >
                      {chapters.slice(1).map((c) => (
                        <i
                          key={c.title}
                          style={{ left: (c.start / end) * 100 + "%" }}
                        />
                      ))}
                    </div>
                    <input
                      type="range"
                      min="0"
                      max={end}
                      step=".01"
                      value={time}
                      aria-label="Tour position"
                      aria-valuetext={clock + " " + chapter.title}
                      onPointerDown={(event) => {
                        dragging.current = running;
                        event.currentTarget.setPointerCapture(event.pointerId);
                        setPlaying(false);
                      }}
                      onPointerUp={release}
                      onPointerCancel={release}
                      onChange={(event) =>
                        seek(Number(event.target.value), false)
                      }
                    />
                  </div>
                  <div className="bar">
                    <button
                      className="play"
                      aria-label={
                        running ? "Pause" : finished ? "Replay tour" : "Play"
                      }
                      onClick={toggle}
                    >
                      <Icon
                        name={running ? "pause" : finished ? "replay" : "play"}
                      />
                    </button>
                    <button
                      title="Replay chapter"
                      onClick={() => seek(chapter.start, true)}
                    >
                      <Icon name="replay" />
                    </button>
                    <button
                      title="Previous action"
                      onClick={() =>
                        seek(actions.findLast((a) => a < time - 0.42) ?? 0)
                      }
                    >
                      <Icon name="back" />
                    </button>
                    <button
                      title="Next action"
                      onClick={() =>
                        seek(actions.find((a) => a > time + 0.2) ?? end)
                      }
                    >
                      <Icon name="next" />
                    </button>
                    <time>{clock}</time>
                    <span className="grow" />
                    <select
                      aria-label="Playback speed"
                      value={speed}
                      onChange={(e) => setSpeed(Number(e.target.value))}
                    >
                      {[0.5, 0.75, 1, 1.25, 1.5, 2].map((v) => (
                        <option key={v} value={v}>
                          {v}×
                        </option>
                      ))}
                    </select>
                    <button
                      title={expanded ? "Exit full screen" : "Full screen"}
                      onClick={() => void zoom()}
                    >
                      <Icon name={expanded ? "small" : "full"} />
                    </button>
                  </div>
                </div>
              </div>
              <aside>
                {finished ? (
                  <>
                    <div className="kicker">Tour complete</div>
                    <h1>Start your own circuit.</h1>
                    <p>
                      Start from scratch or build on an open design in Gallery.
                    </p>
                    <div className="launch">
                      <a className="btn" href="/editor">
                        Start designing ↗
                      </a>
                      <a className="link" href="/">
                        Explore Gallery ↗
                      </a>
                    </div>
                    <div className="links">
                      <button className="link" onClick={() => seek(0, true)}>
                        Replay tour
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <h1>{chapter.head}</h1>
                    <p>{chapter.body}</p>
                    <div className="beats">
                      {chapter.beats.map(([start, title]) => (
                        <button
                          key={start}
                          aria-current={
                            start === active?.[0] ? true : undefined
                          }
                          onClick={() => seek(start, running || !reduced())}
                        >
                          <time>{stamp(start)}</time>
                          {title}
                        </button>
                      ))}
                    </div>
                    <div className="launch">
                      {index === 0 ? (
                        <>
                          <a
                            className="btn"
                            href="/editor"
                            target="_blank"
                            rel="noreferrer"
                          >
                            Open editor ↗
                          </a>
                          <button
                            className="link"
                            onClick={() => open("files")}
                          >
                            Get project
                          </button>
                        </>
                      ) : index === 1 ? (
                        <>
                          <button className="btn" onClick={() => open("agent")}>
                            Set up Agent
                          </button>
                          <button className="link" onClick={() => open("runs")}>
                            View runs
                          </button>
                        </>
                      ) : (
                        <>
                          <button className="btn" onClick={() => open("share")}>
                            Sharing guide
                          </button>
                          <Discord join />
                        </>
                      )}
                    </div>
                  </>
                )}
              </aside>
            </section>
            <div className="bottom">
              <div className="row shortcuts">
                <button onClick={() => open("files")}>
                  <Icon name="book" />
                  Reference designs
                </button>
                <button onClick={() => open("agent")}>
                  <Icon name="spark" />
                  Agent setup
                </button>
                <button onClick={() => open("ask")}>
                  <Icon name="message" />
                  Ask the community
                </button>
                <button
                  className="more"
                  title="More resources"
                  aria-label="More resources"
                  onClick={() => open("resources")}
                >
                  •••
                </button>
              </div>
              <button
                className="link advance"
                onClick={() =>
                  finished ? skip() : next ? jump(next.start) : seek(end, false)
                }
              >
                {finished
                  ? "Explore tools"
                  : next
                    ? "Next · " + next.title
                    : "Finish tour"}{" "}
                <Icon name="arrow" />
              </button>
            </div>
          </>
        )}
      </main>
      {panel && (
        <Dialog panel={panel} open={open} close={() => setPanel(null)} />
      )}
    </div>
  );
}
