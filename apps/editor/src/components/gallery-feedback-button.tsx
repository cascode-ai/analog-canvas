/** The feedback mark: a speech bubble in the like's ink. */
export function TalkIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="14"
      height="14"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M12 4a8 8 0 0 0-6.9 12.1L4 20l4-1.1A8 8 0 1 0 12 4Z" />
    </svg>
  );
}

export function AddFeedback({ onClick }: { onClick: () => void }) {
  return (
    <button className="gallery-add-feedback" type="button" onClick={onClick}>
      <TalkIcon /> Add feedback
    </button>
  );
}
