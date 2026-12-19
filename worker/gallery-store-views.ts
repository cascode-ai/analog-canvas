import { VIEWS_SINCE } from "../apps/editor/src/gallery-views";

// A circuit's views live in `gallery_entry_opens` (entry, UTC day, count;
// never who). Days before VIEWS_SINCE counted every Project read, so a
// public number starts there (#3095).

/** Circuit `e`'s views since counting began, as every card shows them. */
export const CARD_VIEWS = `(SELECT COALESCE(SUM(o.opens), 0) FROM gallery_entry_opens o WHERE o.entry_id = e.id AND o.day >= '${VIEWS_SINCE}')`;

/** Circuit `e`'s views over a period: bind its first and last UTC day. */
export const PERIOD_VIEWS =
  "(SELECT COALESCE(SUM(opens), 0) FROM gallery_entry_opens WHERE entry_id = e.id AND day BETWEEN ? AND ?)";
