export function CiteLink({
  entry,
}: {
  entry: { id: string; revisionId?: string };
}) {
  return entry.revisionId ? (
    <a
      className="gallery-cite"
      href={`/g/${encodeURIComponent(entry.id)}/r/${encodeURIComponent(entry.revisionId)}`}
    >
      Cite
    </a>
  ) : (
    <small>Cite unavailable · revision unconfirmed</small>
  );
}
