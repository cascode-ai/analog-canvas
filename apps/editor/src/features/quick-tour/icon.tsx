const icons = {
  edit: "M4 20l5-1L21 7l-4-4L5 15zM14 6l4 4",
  arrow: "M4 12h16m-6-6 6 6-6 6",
  replay: "M4 11a8 8 0 1 1 2 7M4 4v7h7",
  play: "M7 4l13 8-13 8z",
  pause: "M7 5h3v14H7zM15 5h3v14h-3z",
  back: "M6 5v14m13-14L9 12l10 7z",
  next: "M18 5v14M5 5l10 7-10 7z",
  full: "M3 9V3h6m6 0h6v6M3 15v6h6m6 0h6v-6",
  small: "M9 3v6H3m12-6v6h6M9 21v-6H3m12 6v-6h6",
  book: "M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14",
  spark:
    "M10 4c-1 6-2 7-8 8 6 1 7 2 8 8 1-6 2-7 8-8-6-1-7-2-8-8M19 2v5m-2.5-2.5h5",
  message:
    "M20 15a4 4 0 0 1-4 4H9l-5 3 1-5a8 8 0 0 1-2-6c0-5 4-8 9-8s9 3 9 8c0 2 0 3-1 4M8 11h.3m4 0h.3m4 0h.3",
  down: "M4 16v4h16v-4M12 3v12m-5-5 5 5 5-5",
  copy: "M9 8h12v13H9zM5 16H3V3h12v2",
  plot: "M3 3v17h18M5 6h5c4 0 4 9 11 9",
  share: "M4 12v8h16v-8M12 15V3M7 8l5-5 5 5",
  close: "M5 5l14 14m0-14L5 19",
};
export function Icon({ name }: { name: keyof typeof icons }) {
  return (
    <svg
      className="i"
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill={name === "play" || name === "pause" ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={icons[name]} />
    </svg>
  );
}
