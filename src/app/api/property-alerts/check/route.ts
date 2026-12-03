import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { createMlsClient, listingSlug, rawCitiesFor } from "@/lib/mls";
import { brandedEmail } from "@/lib/emailTemplate";

/**
 * Check saved searches for new matching listings.
 * GET /api/property-alerts/check?dryRun=true
 *
 * For each active saved search, finds listings in the MLS grid matching
 * the criteria that were added since last_notified_at (or last 24h).
 *
 * Query params:
 *   dryRun=true  — return matches without sending emails or updating timestamps.
 *   email=...    — only check searches for this email (for testing).
 */
export async function GET(req: NextRequest) {
  const dryRun = req.nextUrl.searchParams.get("dryRun") === "true";
  const filterEmail = req.nextUrl.searchParams.get("email");

  const cms = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
  const mls = createMlsClient();

  // Get active saved searches.
  let q = cms.from("saved_searches").select("*").eq("is_active", true);
  if (filterEmail) q = q.eq("email", filterEmail.toLowerCase().trim());
  const { data: searches, error: sErr } = await q;
  if (sErr) return NextResponse.json({ error: sErr.message }, { status: 500 });

  const results: any[] = [];

  for (const s of searches ?? []) {
    const criteria = s.criteria as Record<string, string>;
    const since = s.last_notified_at
      ? new Date(s.last_notified_at)
      : new Date(Date.now() - 24 * 60 * 60 * 1000);

    // Build MLS query from criteria.
    let mq = mls
      .from("grid")
      .select("ListingKey, ListingId, ListPrice, TotalActualRent, UnparsedAddress, City, BedroomsTotal, BathroomsTotalInteger, StructureTypeText, Media")
      .gte("OriginalEntryTimestamp", since.toISOString())
      .order("OriginalEntryTimestamp", { ascending: false })
      .limit(10);

    if (criteria.cities && Array.isArray(criteria.cities) && criteria.cities.length) {
      // Resolve each normalized city to its raw variants (e.g., "Caledon" -> ["Caledon (Bolton West)", ...]).
      const allVariants: string[] = [];
      for (const c of criteria.cities) {
        try {
          const variants = await rawCitiesFor(c);
          allVariants.push(...variants);
        } catch {
          allVariants.push(c);
        }
      }
      mq = mq.in("City", [...new Set(allVariants)]);
    } else if (criteria.city) {
      mq = mq.ilike("City", `%${criteria.city}%`);
    }
    if (criteria.beds) mq = mq.gte("BedroomsTotal", parseInt(criteria.beds));
    if (criteria.baths) mq = mq.gte("BathroomsTotalInteger", parseFloat(criteria.baths));
    // Price range: rentals carry their price in TotalActualRent (ListPrice is
    // null), so a rent search must filter on the rent — filtering ListPrice
    // excludes every rental and the search can never match.
    const minP = criteria.minPrice ? parseInt(criteria.minPrice) : null;
    const maxP = criteria.maxPrice ? parseInt(criteria.maxPrice) : null;
    if (minP != null || maxP != null) {
      if (criteria.type === "rent") {
        if (minP != null) mq = mq.gte("TotalActualRent", minP);
        if (maxP != null) mq = mq.lte("TotalActualRent", maxP);
      } else if (criteria.type === "sale") {
        if (minP != null) mq = mq.gte("ListPrice", minP);
        if (maxP != null) mq = mq.lte("ListPrice", maxP);
      } else {
        const saleConds = [minP != null ? `ListPrice.gte.${minP}` : null, maxP != null ? `ListPrice.lte.${maxP}` : null].filter(Boolean).join(",");
        const rentConds = [minP != null ? `TotalActualRent.gte.${minP}` : null, maxP != null ? `TotalActualRent.lte.${maxP}` : null].filter(Boolean).join(",");
        mq = mq.or(`and(${saleConds}),and(${rentConds})`);
      }
    }
    if (criteria.homeType) mq = mq.ilike("StructureTypeText", `%${criteria.homeType}%`);
    if (criteria.type === "rent") mq = mq.not("TotalActualRent", "is", null);
    if (criteria.type === "sale") mq = mq.not("ListPrice", "is", null);

    const { data: matches, error: mErr } = await mq;
    if (mErr) {
      results.push({ email: s.email, error: mErr.message });
      continue;
    }

    const matchList = (matches ?? []).map((m: any) => ({
      key: m.ListingKey,
      slug: listingSlug(m),
      mls: m.ListingId,
      price: m.ListPrice ?? m.TotalActualRent,
      address: m.UnparsedAddress,
      city: m.City,
      beds: m.BedroomsTotal,
      baths: m.BathroomsTotalInteger,
      type: m.StructureTypeText,
      photo: m.Media,
      isRent: m.TotalActualRent != null && m.ListPrice == null,
    }));

    results.push({
      email: s.email,
      criteria: s.criteria_summary,
      newMatches: matchList.length,
      matches: matchList,
      wouldSend: matchList.length > 0 && !dryRun,
    });

    // Send the email first; only advance last_notified_at after a successful
    // send, so a failed send is retried on the next run instead of lost.
    if (!dryRun && matchList.length > 0) {
      let sent = false;
      if (s.email) {
        const subject = `${matchList.length} new ${matchList.length === 1 ? "listing" : "listings"} matching your search`;
        const html = buildAlertEmail(s.criteria_summary || "Your saved search", matchList, s.unsubscribe_token);
        try {
          const { error: sendErr } = await cms.functions.invoke("send-email", {
            body: {
              to_email: s.email,
              subject,
              html_body: html,
              body: `${matchList.length} new listings matching your search.`,
              from_email: "noreply@getsetsold.ca",
              reply_to: "rohit@getsetsold.ca",
            },
          });
          if (sendErr) {
            results[results.length - 1].emailError = sendErr.message;
          } else {
            sent = true;
            results[results.length - 1].emailSent = true;
          }
        } catch (e) {
          results[results.length - 1].emailError = e instanceof Error ? e.message : "Failed";
        }
      } else {
        results[results.length - 1].emailError = "No email address";
      }
      if (sent) {
        await cms.from("saved_searches").update({ last_notified_at: new Date().toISOString() }).eq("id", s.id);
      }
    }
  }

  return NextResponse.json({ dryRun, checked: results.length, results });
}

function buildAlertEmail(criteriaSummary: string, matches: any[], unsubscribeToken: string): string {
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || "https://cms.rohit-910.workers.dev";
  const maxShow = 6;
  const shown = matches.slice(0, maxShow);
  const remaining = matches.length - shown.length;

  const cards = shown.map((m) => `
    <div style="margin:0 0 16px;border:1px solid #e8e8e8;border-radius:16px;overflow:hidden;background:#ffffff;box-shadow:0 2px 8px rgba(0,0,0,0.04);">
      <div style="position:relative;">
        ${m.photo ? `<img src="${m.photo}" alt="" style="width:100%;height:200px;object-fit:cover;display:block;">` : ""}
        <span style="position:absolute;top:12px;left:12px;background:rgba(0,0,0,0.75);color:#fff;font-size:11px;font-weight:600;padding:4px 10px;border-radius:20px;letter-spacing:0.5px;">${m.isRent ? "FOR RENT" : "FOR SALE"}</span>
      </div>
      <div style="padding:18px 20px;">
        <div style="font-size:20px;font-weight:800;color:#111;letter-spacing:-0.3px;">$${Number(m.price).toLocaleString()}${m.isRent ? "<span style='font-size:14px;font-weight:500;color:#666;'>/mo</span>" : ""}</div>
        <div style="font-size:14px;color:#1a1a1a;margin:6px 0 2px;font-weight:500;">${m.address}</div>
        <div style="font-size:13px;color:#888;">${m.city}</div>
        <div style="display:flex;gap:16px;margin-top:10px;padding-top:12px;border-top:1px solid #f0f0f0;">
          ${m.beds ? `<span style="font-size:13px;color:#555;"><strong style="color:#111;">${m.beds}</strong> bd</span>` : ""}
          ${m.baths ? `<span style="font-size:13px;color:#555;"><strong style="color:#111;">${m.baths}</strong> ba</span>` : ""}
          ${m.type ? `<span style="font-size:13px;color:#555;">${m.type}</span>` : ""}
        </div>
        <a href="${siteUrl}/real-estate/${encodeURIComponent(m.key)}/${m.slug}" style="display:inline-block;margin-top:14px;background:#111111;color:#ffffff;text-decoration:none;padding:10px 28px;border-radius:999px;font-size:14px;font-weight:600;">View Listing</a>
      </div>
    </div>`).join("");

  const viewAll = remaining > 0 ? `
    <div style="text-align:right;margin:8px 0 16px;">
      <a href="${siteUrl}/listings" style="display:inline-block;background:#f5f5f5;color:#111;text-decoration:none;padding:10px 24px;border-radius:999px;font-size:14px;font-weight:600;border:1px solid #e0e0e0;">View all ${matches.length} listings →</a>
    </div>` : "";

  return brandedEmail({
    kicker: "NEW LISTINGS FOR YOU",
    title: `${matches.length} new ${matches.length === 1 ? "listing" : "listings"} matching your search`,
    greeting: "Hi there,",
    bodyHtml: `
      <p style="margin:0 0 20px;">These just hit the market for your saved search:<br>
      <span style="background:#f0f4fa;padding:4px 10px;border-radius:6px;font-size:13px;font-weight:500;">${criteriaSummary}</span></p>
      ${cards}
      ${viewAll}
      <p style="margin:24px 0 0;font-size:13px;color:#888;text-align:center;">
        <a href="${siteUrl}/property-alerts/manage" style="color:#0099cc;text-decoration:none;">Manage your alerts</a>
        <span style="color:#ccc;margin:0 8px;">·</span>
        <a href="${siteUrl}/api/property-alerts/unsubscribe?token=${unsubscribeToken}" style="color:#0099cc;text-decoration:none;">Unsubscribe</a>
      </p>`,
    footerNote: "You're receiving this because you saved a property search on GetSetSold.ca.",
  });
}
