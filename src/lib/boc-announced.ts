/* Announced Bank of Canada decision layer.
 *
 * Problem it solves: the Valet daily target-rate series (V39079) records the
 * rate *in effect* on each business day, and since 2021 a BoC change takes
 * effect the day AFTER its announcement. So on decision day itself Valet
 * still shows the old rate, and the guide/block look a day behind.
 *
 * This layer reads the Bank's press-release RSS feed — published minutes
 * after each 9:45am ET announcement — and returns the latest announced
 * decision with its effective date (announcement + 1 business day). It is
 * an *overlay*, not a replacement:
 * - It only ever overrides the target rate (and the mechanically derived
 *   bank rate, target + 0.25). Prime is NEVER overridden here: prime
 *   follows bank announcements and arrives later, via Valet, as before.
 * - Any fetch or parse failure returns null and callers fall back to the
 *   existing Valet-only behaviour. A failed announced fetch must never
 *   break a page.
 *
 * Source note (Dec 9, 2026): the first version scraped the Bank's
 * key-interest-rate page, but bankofcanada.ca sits behind Akamai bot
 * protection and answers automated fetches with 403 Access Denied, so the
 * layer silently never fired in production. The press-release feed
 * carries the same facts in its first sentence — but Akamai also blocks
 * Cloudflare Workers egress, so the server fetch below may still fail in
 * production. The feed is CORS-open (Access-Control-Allow-Origin: *), so
 * BocTracker falls back to fetching and parsing it in the visitor's
 * browser, which Akamai lets through. Keep the parser pure/shared.
 */

export interface AnnouncedDecision {
  /** Announcement date (YYYY-MM-DD), e.g. the scheduled decision date. */
  date: string;
  /** Announced target for the overnight rate, in percent. */
  target: number;
  /** Change vs the previous decision, in points (0 for a hold). */
  change: number;
  /** Date the change takes effect (YYYY-MM-DD): announcement + 1 business day. */
  effectiveDate: string;
}

export const PRESS_RELEASE_FEED_URL =
  "https://www.bankofcanada.ca/content_type/press-releases/feed/";

function stripTags(s: string): string {
  return s
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Parse the latest FAD (fixed announcement date) press release out of the
 * Bank's press-release feed (RDF/RSS 1.0). The announcement date comes
 * from the release URL slug (fad-press-release-YYYY-MM-DD); the target and
 * change come from the description's first sentence, which the Bank words
 * consistently:
 *   hike: "increased its target for the overnight rate by 25 basis
 *          points to 2.75%, with the Bank Rate at 3% ..."
 *   cut:  "reduced its target for the overnight rate by 25 basis
 *          points to 2.25%, ..."
 *   hold: "held its target for the overnight rate at 2.25%, ..."
 * Returns null when no FAD release matches (feed redesigned, blocked...).
 */
export function parsePressReleaseFeed(
  xml: string,
): Omit<AnnouncedDecision, "effectiveDate"> | null {
  const itemRe = /<item [^>]*>([\s\S]*?)<\/item>/gi;
  let item: RegExpExecArray | null;
  while ((item = itemRe.exec(xml)) !== null) {
    const link = item[1].match(/<link>([\s\S]*?)<\/link>/i)?.[1] ?? "";
    const date = link.match(/fad-press-release-(\d{4}-\d{2}-\d{2})/)?.[1];
    if (!date) continue;
    const desc = stripTags(
      item[1].match(/<description>([\s\S]*?)<\/description>/i)?.[1] ?? "",
    );
    const moved = desc.match(
      /(increased|reduced) its target for the overnight rate by (\d+(?:\.\d+)?) basis points to (\d+(?:\.\d+)?)%/i,
    );
    if (moved) {
      const target = parseFloat(moved[3]);
      const bps = parseFloat(moved[2]);
      if (!isFinite(target) || !isFinite(bps)) continue;
      const change = (moved[1].toLowerCase() === "increased" ? bps : -bps) / 100;
      return { date, target, change };
    }
    const held = desc.match(
      /held its target for the overnight rate at (\d+(?:\.\d+)?)%/i,
    );
    if (held) {
      const target = parseFloat(held[1]);
      if (!isFinite(target)) continue;
      return { date, target, change: 0 };
    }
    // Latest FAD release didn't parse — don't fall through to an older
    // decision and present it as current.
    return null;
  }
  return null;
}

/** Announcement + 1 day, skipping Saturday/Sunday. All scheduled BoC dates
 *  are Wednesdays, so this is normally just the next day. */
export function effectiveDateFor(announcementIso: string): string {
  const d = new Date(announcementIso + "T00:00:00");
  do {
    d.setDate(d.getDate() + 1);
  } while (d.getDay() === 0 || d.getDay() === 6);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * Fetch the latest announced decision. Cached 5 minutes: fresh enough to
 * show a decision within minutes of its 9:45am ET announcement, without
 * hammering the Bank's site on every page view. Never throws.
 */
export async function fetchAnnouncedDecision(): Promise<AnnouncedDecision | null> {
  try {
    const r = await fetch(PRESS_RELEASE_FEED_URL, {
      next: { revalidate: 300 },
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "application/rss+xml, application/xml, text/xml, */*",
        "Accept-Language": "en-CA,en;q=0.9",
      },
    });
    if (!r.ok) return null;
    const xml = await r.text();
    const parsed = parsePressReleaseFeed(xml);
    if (!parsed) return null;
    return { ...parsed, effectiveDate: effectiveDateFor(parsed.date) };
  } catch {
    return null;
  }
}
