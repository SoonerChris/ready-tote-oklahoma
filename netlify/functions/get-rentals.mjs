// POST /.netlify/functions/get-rentals
// Returns the rental log plus today's computed reminders.
// Admin only (signed-in session, see lib-auth.mjs) (same secret as the invoice admin page).

import { getStore } from "@netlify/blobs";
import { computeReminders, reviewMessageFor, deliveryMessageFor, pickupMessageFor, followupMessageFor, paymentReminderMessageFor, pickupAddressRequestMessageFor, invoiceSentMessageFor, lostChargeMessageFor } from "./lib-reminders.mjs";
import { getSettings } from "./settings.mjs";
import { accessLevel } from "./lib-auth.mjs";

export default async (request) => {
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }
  let body;
  try { body = await request.json(); } catch { return new Response("Invalid JSON", { status: 400 }); }
  const access = await accessLevel(request, body);
  if (!access) {
    return new Response("Unauthorized", { status: 401 });
  }

  const store = getStore({ name: "rentals", consistency: "strong" });
  const { blobs } = await store.list();
  const fetched = await Promise.all(
    blobs.map(async (b) => {
      const r = await store.get(b.key, { type: "json" });
      return r ? { key: b.key, ...r } : null;
    })
  );
  const rentals = fetched.filter(Boolean);

  // Inventory-only login: just what the Inventory page needs. No prices,
  // phones, emails, addresses, payments or texts.
  if (access === "inventory") {
    const KEEP = ["key", "name", "package", "toteCount", "dollyCount", "serviceType", "cancelled", "dropoffDate", "dropoffTime",
      "pickupDate", "pickupTime", "deliveredAt", "pickedUpAt", "cleanedAt", "cleanedTotes"];
    const slim = rentals.map((r) => Object.fromEntries(KEEP.filter((k) => r[k] !== undefined).map((k) => [k, r[k]])));
    return new Response(JSON.stringify({ rentals: slim }), { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
  }

  const metaStore = getStore({ name: "meta", consistency: "strong" });
  let sentFlags = {};
  try { sentFlags = (await metaStore.get("sentFlags", { type: "json" })) || {}; } catch {}
  let paidFlags = {};
  try { paidFlags = (await metaStore.get("paidFlags", { type: "json" })) || {}; } catch {}
  let paidVia = {};
  try { paidVia = (await metaStore.get("paidVia", { type: "json" })) || {}; } catch {}
  let skippedFlags = {};
  try { skippedFlags = (await metaStore.get("skippedFlags", { type: "json" })) || {}; } catch {}

  const reviewLink = process.env.GOOGLE_REVIEW_LINK || "";
  const reminders = computeReminders(rentals, reviewLink, sentFlags, paidFlags);

  // Flag which rentals already have a delivery/pickup proof photo, using a
  // single list() call rather than checking each rental individually.
  const photosStore = getStore({ name: "photos", consistency: "strong" });
  let photoKeys = new Set();
  try {
    const { blobs } = await photosStore.list();
    photoKeys = new Set(blobs.map((b) => b.key));
  } catch {}
  for (const r of rentals) {
    r.hasDeliveryPhoto = photoKeys.has(`${r.key}:delivery`);
    r.hasPickupPhoto = photoKeys.has(`${r.key}:pickup`);
    // A rental's militaryIdKey is only set when it was carried over from a
    // booking request that had a customer self-uploaded ID (a client-
    // generated key, since no rental record existed yet at that point);
    // it falls back to the rental's own key otherwise, so a staff-added
    // photo (uploaded directly from admin-rentals.html) is found the same way.
    r.militaryIdKey = r.militaryIdKey || r.key;
    r.hasMilitaryIdPhoto = photoKeys.has(`${r.militaryIdKey}:military_id`);
  }

  // Stock lost or damaged by a customer, logged on Inventory against the rental
  try {
    const inv = getStore({ name: "inventory", consistency: "strong" });
    const { blobs } = await inv.list();
    // (stock logged by a lost tote charge shows with the charge instead)
    const events = (await Promise.all(blobs.map((b) => inv.get(b.key, { type: "json" })))).filter((e) => e && e.rentalKey && !e.lostCharge);
    const byKey = {};
    for (const e of events) (byKey[e.rentalKey] ||= []).push({ date: e.date, item: e.item || "tote", type: e.type, quantity: e.quantity });
    for (const r of rentals) if (byKey[r.key]) r.stockLosses = byKey[r.key];
  } catch {}

  // On-demand text links for every rental (All Rentals list)
  for (const r of rentals) {
    const rv = reviewMessageFor(r, reviewLink);
    const dv = deliveryMessageFor(r);
    const pv = pickupMessageFor(r);
    const fv = followupMessageFor(r);
    const pr = paymentReminderMessageFor(r);
    const av = pickupAddressRequestMessageFor(r);
    const iv = invoiceSentMessageFor(r);
    r.reviewSms = rv.sms;
    r.deliverySms = dv.sms;
    r.pickupSms = pv.sms;
    r.followupSms = fv.sms;
    r.paymentReminderSms = pr.sms;
    r.addressCheckSms = av.sms;
    r.invoiceSentSms = iv.sms;
    if (r.lostCharge) {
      r.lostNoticeSms = lostChargeMessageFor(r).sms;
      r.lostReminderSms = lostChargeMessageFor(r, { reminder: true }).sms;
    }
  }

  // Lost tote fees and pay link (App & alerts), for the Lost totes form
  let lost = {};
  try { const s = await getSettings(); lost = { link: s.lostToteLink || "", toteFee: s.lostToteFee ?? null, dollyFee: s.lostDollyFee ?? null }; } catch {}

  return new Response(JSON.stringify({ rentals, reminders, sentFlags, paidFlags, paidVia, skippedFlags, reviewLinkMissing: !reviewLink, lostSettings: lost }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
};
