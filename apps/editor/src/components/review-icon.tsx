const paths = {
  top: "M5 4h14M12 21V8m-5 5 5-5 5 5",
  wrap: "M3 6h18M3 11h14a4 4 0 0 1 0 8h-4m3-3-3 3 3 3M3 16h5",
  copy: "M8 8h12v13H8zM4 16V3h12",
  check: "m4 12 5 5L20 6",
  expand: "M9 4H4v5M15 4h5v5M4 15v5h5M20 15v5h-5",
  restore: "M4 9h5V4M20 9h-5V4M9 20v-5H4M15 20v-5h5",
  issue: "M5 21V4c5-4 9 4 15 0v10c-6 4-10-4-15 0",
  send: "M21 3 3 10l8 3 3 8 7-18ZM11 13 21 3",
  retry: "M3 4v6h6M3 10a9 9 0 1 1 1 7",
  close: "M6 6l12 12M6 18 18 6",
  pending: "M5 12h1m5 0h1m5 0h1",
};

export function sendControl(
  kind: "reply" | "issue" | "comment",
  sending: boolean,
  retry: boolean,
): { icon: "pending" | "retry" | "send"; label: string } {
  if (sending) return { icon: "pending", label: "Posting…" };
  if (retry) return { icon: "retry", label: "Retry " + kind };
  const labels = {
    reply: "Post reply",
    issue: "Submit issue",
    comment: "Comment",
  };
  return { icon: "send", label: labels[kind] };
}

export function ReviewIcon({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      stroke="currentColor"
      fill="none"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  );
}
