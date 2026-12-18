import { useState, useEffect } from "react";
const tipKey = "icm.navigation.seen";
export function needsNavigationTip() {
  try {
    return !localStorage.getItem(tipKey);
  } catch {
    return false;
  }
}
export function NavigationTip() {
  const [visible, setVisible] = useState(needsNavigationTip);
  useEffect(() => {
    if (visible) {
      try {
        localStorage.setItem(tipKey, "1");
      } catch {
        /* Storage may be read-only. */
      }
    }
  }, [visible]);
  return visible ? (
    <aside className="navigation-tip">
      Plugins and Changelog are under Analog Canvas ▾
      <button
        type="button"
        aria-label="Dismiss navigation tip"
        onClick={() => setVisible(false)}
      >
        ×
      </button>
    </aside>
  ) : null;
}
