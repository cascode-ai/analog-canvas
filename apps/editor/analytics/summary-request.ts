import type { Summary } from "./AnalyticsPage";

/** Start once beside the route chunk. A failed response stays observable to the page. */
export function loadAnalyticsSummary(signal: AbortSignal): Promise<Summary> {
  const key = new URLSearchParams(window.location.search).get("key");
  const url = key
    ? `/api/analytics?key=${encodeURIComponent(key)}`
    : "/api/analytics";
  return fetch(url, { headers: { Accept: "application/json" }, signal }).then(
    (response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.json() as Promise<Summary>;
    },
  );
}
