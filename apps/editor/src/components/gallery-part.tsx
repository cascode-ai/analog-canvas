import {
  Component,
  createElement,
  lazy,
  Suspense,
  type ComponentProps,
  type ComponentType,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

/** The file of a part could not be fetched; anything else is a real crash. */
class PartLoadError extends Error {}

/** A part that did not load, said over the wall, which stays. */
export function GalleryPartFailed({
  text = "Part of this page could not load. Check your connection, then reload.",
  dismiss,
}: {
  text?: string;
  dismiss?: () => void;
}) {
  // Over the page, wherever the part was: a tile moves what is fixed inside
  // it, a closed menu hides it, and only an open dialog is above the page.
  return createPortal(
    <aside
      className="gallery-owner-toast"
      data-testid="gallery-part-failed"
      data-ok={false}
    >
      <span role="alert">
        <span className="gallery-owner-toast-mark" aria-hidden="true">
          !
        </span>{" "}
        {text}
      </span>
      {dismiss ? (
        <button type="button" onClick={dismiss}>
          Close
        </button>
      ) : (
        // A browser may remember a file it failed to fetch until the page
        // reloads, so asking for it again here would not help.
        <button type="button" onClick={() => window.location.reload()}>
          Reload
        </button>
      )}
    </aside>,
    document.querySelector("dialog[open]") ?? document.body,
  );
}

class PartBoundary extends Component<
  { failed: ReactNode; children: ReactNode },
  { error: unknown }
> {
  override state: { error: unknown } = { error: null };
  static getDerivedStateFromError(error: unknown) {
    return { error };
  }
  override render() {
    const { error } = this.state;
    if (error === null) return this.props.children;
    if (error instanceof PartLoadError) return this.props.failed;
    // A part that breaks while it renders is the crash page's to show.
    throw error;
  }
}

/**
 * A part of the Gallery page that loads on its own. When its file cannot be
 * fetched, only that part is missing (#3172): `failed` stands in its place,
 * by default a notice that offers to reload.
 */
export function galleryPart<C extends ComponentType<any>>(
  load: () => Promise<{ default: C }>,
  {
    loading = null,
    failed = <GalleryPartFailed />,
  }: { loading?: ReactNode; failed?: ReactNode } = {},
): ComponentType<ComponentProps<C>> {
  const Part = lazy(() =>
    load().catch((cause: unknown) => {
      throw new PartLoadError("A part of the Gallery could not load", {
        cause,
      });
    }),
  );
  return function GalleryPart(props: ComponentProps<C>) {
    return (
      <PartBoundary failed={failed}>
        <Suspense fallback={loading}>{createElement(Part, props)}</Suspense>
      </PartBoundary>
    );
  };
}
