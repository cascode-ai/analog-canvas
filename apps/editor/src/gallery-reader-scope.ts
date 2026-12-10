import type { SessionUser } from "./components/account";

export const GALLERY_READER_HEADER = "X-Gallery-Reader";

export function galleryReaderScope(user: SessionUser | null): string {
  return encodeURIComponent(
    JSON.stringify(
      user && [
        user.id,
        user.role,
        !!user.isAdmin,
        !!user.isOwner,
        user.seat ?? "",
      ],
    ),
  );
}
