import { useEffect, useState } from "react";
import "./portfolio.css";
import { profileChanged, visibilityNotice } from "./portfolio-visibility";

const fields = [
  ["username", "Public username", 30],
  ["bio", "Bio", 240],
  ["affiliation", "Affiliation", 80],
  ["website", "Website", 250],
  ["github", "GitHub profile", 100],
] as const;
const path = "/api/auth/portfolio";
type Details = Partial<Record<(typeof fields)[number][0], string>> & {
  username: string;
  visible?: boolean;
  traffic?: boolean;
  version?: number;
};
export function PortfolioSettings({
  seat,
  account,
}: {
  seat: boolean;
  account: string;
}) {
  const [saved, set] = useState<Details>();
  const [visible, toggle] = useState<boolean>();
  const [traffic, shareTraffic] = useState<boolean>();
  const [busy, saving] = useState(false);
  const [notice, report] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void fetch(path, { signal: controller.signal })
      .then(async (response) => {
        const data = (await response.json()) as Details;
        if (response.ok && data.username) set(data);
        else report("Portfolio unavailable.");
      })
      .catch(() => {
        if (!controller.signal.aborted) report("Portfolio unavailable.");
      });
    return () => controller.abort();
  }, []);
  async function save(form: HTMLFormElement) {
    saving(true);
    report("");
    try {
      const result = await fetch(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...Object.fromEntries(new FormData(form)),
          account,
          version: saved?.version,
          visible,
          traffic,
        }),
      });
      if (result.ok) {
        set(await result.json());
        toggle(undefined);
        shareTraffic(undefined);
        profileChanged();
        report("Portfolio saved.");
      } else
        report(
          result.status === 409
            ? (await result.json()).error === "preference-changed"
              ? "Profile changed. Reload before saving."
              : "This username is already reserved."
            : result.status === 400
              ? "Check the username and public fields. Use HTTPS links and a GitHub profile URL."
              : "Could not save the portfolio.",
        );
    } catch {
      report("Could not save the portfolio.");
    } finally {
      saving(false);
    }
  }
  return (
    <section
      className="account-page-section portfolio-settings"
      aria-label="Public portfolio"
    >
      <h3>Public portfolio</h3>
      {saved && <a href={"/@" + saved.username}>@{saved.username}</a>}
      {saved && !seat ? (
        <form
          key={saved.username}
          onSubmit={(event) => {
            event.preventDefault();
            void save(event.currentTarget);
          }}
        >
          <p className="account-page-note">
            When your profile is visible, these details are public. Use 3–30
            letters (A–Z), digits, underscores or hyphens for your username. Old
            links keep working.
          </p>
          <label className="portfolio-visibility">
            <span>
              <input
                type="checkbox"
                checked={visible ?? saved.visible ?? true}
                disabled={busy}
                onChange={(event) => toggle(event.currentTarget.checked)}
              />{" "}
              Show my public profile
            </span>
            <small>{visibilityNotice}</small>
          </label>
          <label className="portfolio-visibility">
            <span>
              <input
                type="checkbox"
                checked={traffic ?? saved.traffic ?? true}
                disabled={busy}
                onChange={(event) => shareTraffic(event.currentTarget.checked)}
              />{" "}
              Show traffic statistics
            </span>
            <small>
              Share Project opens on your public profile and circuit cards.
              Hiding your profile keeps your choice. You can always see your own
              Insights.
            </small>
          </label>
          {fields.map(([key, label, max]) => (
            <label key={key}>
              {label}
              <input
                name={key}
                type={key === "github" || key === "website" ? "url" : "text"}
                maxLength={max}
                required={key === "username"}
                placeholder={
                  key === "github"
                    ? "https://github.com/username"
                    : key === "website"
                      ? "https://"
                      : undefined
                }
                defaultValue={saved[key] ?? ""}
              />
            </label>
          ))}
          <button
            className="account-page-primary"
            disabled={busy}
            type="submit"
          >
            Save portfolio
          </button>
        </form>
      ) : null}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
