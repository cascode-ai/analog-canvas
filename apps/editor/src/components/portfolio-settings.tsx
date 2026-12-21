import { useEffect, useState } from "react";
import "./portfolio.css";
import { profileChanged, visibilityNotice } from "./portfolio-visibility";

const profileFields = [
  ["username", "Public username", 30],
  ["bio", "Bio", 240],
  ["affiliation", "Affiliation", 80],
] as const;
const linkFields = [
  ["website", "Website", 250],
  ["github", "GitHub profile", 100],
] as const;
const fields = [...profileFields, ...linkFields] as const;
type FieldKey = (typeof fields)[number][0];
const path = "/api/auth/portfolio";
type Details = Partial<Record<FieldKey, string>> & {
  username: string;
  visible?: boolean;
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
        }),
      });
      if (result.ok) {
        set(await result.json());
        toggle(undefined);
        profileChanged();
        report("Portfolio saved.");
      } else {
        report(
          result.status === 409
            ? (await result.json()).error === "preference-changed"
              ? "Profile changed. Reload before saving."
              : "This username is already reserved."
            : result.status === 400
              ? "Check the username and public fields. Use HTTPS links and a GitHub profile URL."
              : "Could not save the portfolio.",
        );
      }
    } catch {
      report("Could not save the portfolio.");
    } finally {
      saving(false);
    }
  }

  function renderFields(
    group: readonly (readonly [FieldKey, string, number])[],
  ) {
    return group.map(([key, label, max]) => (
      <label key={key} className="portfolio-setting-field">
        <span>{label}</span>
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
          defaultValue={saved?.[key] ?? ""}
        />
      </label>
    ));
  }

  return (
    <section
      className="account-page-section portfolio-settings"
      aria-label="Public portfolio"
    >
      <div className="portfolio-settings-heading">
        <div>
          <h3>Public portfolio</h3>
          <p>
            Keep public identity, links and visibility in one compact place.
          </p>
        </div>
        {saved && <a href={`/@${saved.username}`}>@{saved.username}</a>}
      </div>
      {saved && !seat ? (
        <form
          key={saved.username}
          onSubmit={(event) => {
            event.preventDefault();
            void save(event.currentTarget);
          }}
        >
          <p className="account-page-note portfolio-settings-intro">
            These details are public when your profile is visible. Usernames use
            3–30 letters, digits, underscores or hyphens. Old links keep
            working.
          </p>
          <section
            className="portfolio-settings-group"
            aria-labelledby="portfolio-settings-profile"
          >
            <div className="portfolio-settings-group-heading">
              <h4 id="portfolio-settings-profile">Profile identity</h4>
              <p>Name the profile visitors see and the URL they share.</p>
            </div>
            <div className="portfolio-settings-fields">
              {renderFields(profileFields)}
            </div>
          </section>
          <section
            className="portfolio-settings-group"
            aria-labelledby="portfolio-settings-links"
          >
            <div className="portfolio-settings-group-heading">
              <h4 id="portfolio-settings-links">Links</h4>
              <p>Optional references that appear below your bio.</p>
            </div>
            <div className="portfolio-settings-fields">
              {renderFields(linkFields)}
            </div>
          </section>
          <section
            className="portfolio-settings-group"
            aria-labelledby="portfolio-settings-visibility"
          >
            <div className="portfolio-settings-group-heading">
              <h4 id="portfolio-settings-visibility">Visibility</h4>
              <p>Choose whether visitors can open your public profile.</p>
            </div>
            <label className="portfolio-visibility">
              <span>
                <input
                  type="checkbox"
                  checked={visible ?? saved.visible ?? true}
                  disabled={busy}
                  onChange={(event) => toggle(event.currentTarget.checked)}
                />
                <strong>Show my public profile</strong>
              </span>
              <small>{visibilityNotice}</small>
            </label>
            <p className="portfolio-settings-pin-note">
              Pinned circuits are managed from the Circuits tab. Profiles can
              show up to six pins.
            </p>
          </section>
          <div className="portfolio-settings-footer">
            <button
              className="account-page-primary"
              disabled={busy}
              type="submit"
            >
              Save portfolio
            </button>
          </div>
        </form>
      ) : saved ? (
        <p className="account-page-note">
          AI accounts do not own a public portfolio. Switch back to your
          personal account to edit it.
        </p>
      ) : null}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
