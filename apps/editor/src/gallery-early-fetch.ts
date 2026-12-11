/**
 * The landing page's and Review's first Gallery requests, started by an inline script in
 * index.html as soon as the browser reads it (#1592), beside the entry
 * script's download instead of after it has run. The wall's own loaders then
 * take those responses when they ask for the same URL.
 */
import {
  GALLERY_ORDER_KEY,
  GALLERY_SEED_GLOBAL,
  GALLERY_SEED_KEY,
  STORED_GALLERY_ORDERS,
  type GalleryOrder,
} from "./gallery-order";
import { EXAMPLE_HOSTS, LOCAL_GALLERY_REPLICA } from "./gallery-source";

/**
 * The first page, the pinned circuits above it (#2758) and its tag counts,
 * as the unfiltered wall asks for them in the order it opens with (#1615); a
 * shuffle names its seed.
 */
export function galleryEarlyUrls(
  order: GalleryOrder,
  seed: string,
): [string, string, string] {
  const feed =
    order === "random"
      ? `/api/gallery?tier=auto&order=random&seed=${seed}`
      : order === "newest"
        ? "/api/gallery?tier=auto"
        : `/api/gallery?tier=auto&order=${order}`;
  return [
    feed,
    "/api/gallery?tier=auto&pinned=1",
    "/api/gallery/tags?tier=auto",
  ];
}

const GALLERY_EARLY_GLOBAL = "__icmGalleryEarly";

/** Where the wall remembers its filters: gallery-filters' GALLERY_FILTERS_KEY. */
export const GALLERY_EARLY_FILTERS_KEY = "icm.gallery-filters.v1";

/**
 * Whether the wall opens unfiltered, so that the early requests are the ones
 * it will ask: the address carries no query, and the remembered filters
 * narrow nothing the first page is asked with (or cannot be read, which
 * resolveGalleryFilters reads as none). A narrowed wall asks for itself, and
 * an early unfiltered request would only be wasted.
 */
const OPENS_UNFILTERED =
  `function(search,raw){if(search)return false;var s;` +
  `try{s=raw&&JSON.parse(raw)}catch(e){return true}` +
  `if(!s||typeof s!=="object"||Array.isArray(s))return true;` +
  // Conservatively defer any kept choice to the canonical filter reader.
  // Unknown future filters must not start a different, unfiltered request.
  `return Object.keys(s).every(function(k){var v=s[k];` +
  // The search and the netlist side are never restored (resolveGalleryFilters).
  `if(k==="search"||k==="netlistable"||k==="withoutNetlist")return true;` +
  `if(k==="view")return v==="gallery";` +
  `if(k==="tier")return v==="auto"||v==null||v==="";` +
  `return v==null||v===false||v===""||(Array.isArray(v)&&v.length===0)})}`;

/**
 * The address's query as the wall reads it: a reload drops the text search
 * (#1675) and the netlist side (gallery-filters' resolveGalleryFilters),
 * keeping everything else.
 */
const OPENING_SEARCH =
  `function(){var search=location.search;try{` +
  `var nav=performance.getEntriesByType("navigation")[0];` +
  `if(nav&&nav.type==="reload"){var params=new URLSearchParams(search);` +
  `params.delete("q");params.delete("netlist");search=params.toString()}}catch(e){}return search}`;

type EarlyResponses = Record<string, Promise<Response>>;

/** The first reads for the Gallery wall and Review. */
export function galleryEarlyFetchScript(
  reviewStores: readonly string[],
): string {
  const [, pinnedUrl, tagsUrl] = galleryEarlyUrls("newest", "");
  const keptOrderUrls = Object.fromEntries(
    STORED_GALLERY_ORDERS.map((order) => [
      order,
      galleryEarlyUrls(order, "")[0],
    ]),
  );
  const shuffledUrl = galleryEarlyUrls("random", "")[0];
  return (
    `if(/^\\/?$/.test(location.pathname)&&(${JSON.stringify(EXAMPLE_HOSTS)}.indexOf(location.hostname)<0||window.${LOCAL_GALLERY_REPLICA}===true)){var raw=null;` +
    `try{raw=sessionStorage.getItem(${JSON.stringify(GALLERY_EARLY_FILTERS_KEY)})}catch(e){}` +
    `if((${OPENS_UNFILTERED})((${OPENING_SEARCH})(),raw)){` +
    `var early=window.${GALLERY_EARLY_GLOBAL}={};` +
    // The order the wall opens with (#1615): the reader's kept choice, or a
    // shuffle whose seed the wall then takes up. The URLs are galleryEarlyUrls'.
    `var order="random";try{var kept=localStorage.getItem(${JSON.stringify(GALLERY_ORDER_KEY)});` +
    `if(${JSON.stringify(STORED_GALLERY_ORDERS)}.indexOf(kept)>=0)order=kept}catch(e){}` +
    `var feed=${JSON.stringify(keptOrderUrls)}[order];if(order==="random"){` +
    // The tab keeps its shuffle, so coming back to the wall finds it as left.
    `var seed=null;try{seed=sessionStorage.getItem(${JSON.stringify(GALLERY_SEED_KEY)})}catch(e){}` +
    `if(!/^[a-z0-9]{1,16}$/.test(seed||"")){seed=Math.random().toString(36).slice(2,10)||"s0";` +
    `try{sessionStorage.setItem(${JSON.stringify(GALLERY_SEED_KEY)},seed)}catch(e){}}` +
    `window.${GALLERY_SEED_GLOBAL}=seed;` +
    `feed=${JSON.stringify(shuffledUrl)}+seed}` +
    `[feed,${JSON.stringify(pinnedUrl)},${JSON.stringify(tagsUrl)}].forEach(function(url){` +
    `var response=fetch(url,{credentials:"same-origin"});` +
    `response.catch(function(){});early[url]=response;});}}` +
    `if(/^\\/review\\/?$/.test(location.pathname)){` +
    `var params=new URLSearchParams(location.search),id=params.get("id");` +
    `var early=window.${GALLERY_EARLY_GLOBAL}={};` +
    `var start=function(url,init){var response=fetch(url,init);` +
    `response.catch(function(){});early[url]=response};` +
    `if(id&&/^[A-Za-z0-9_-]+$/.test(id)){` +
    `start("/api/gallery/"+encodeURIComponent(id)+"?summary=1",{credentials:"same-origin"});` +
    `}else{var stores=${JSON.stringify(reviewStores)},scope=params.get("scope");` +
    `(stores.includes(scope)?[scope]:stores).forEach(function(store){` +
    `start("/api/gallery/review/"+store+"/queue",{credentials:"same-origin",priority:"low"});});}}`
  );
}

/**
 * A fetch that answers a URL the inline script already requested with that
 * response, once; any other request, or the same one again, goes out.
 */
export function earlyGalleryFetch(
  responses: EarlyResponses | undefined = (
    globalThis as { [GALLERY_EARLY_GLOBAL]?: EarlyResponses }
  )[GALLERY_EARLY_GLOBAL],
  fallback: typeof fetch = (input, init) => fetch(input, init),
): typeof fetch {
  return (input, init) => {
    const url = typeof input === "string" ? input : null;
    const early = url === null ? undefined : responses?.[url];
    if (url !== null && early) {
      delete responses![url];
      return early;
    }
    return fallback(input, init);
  };
}
