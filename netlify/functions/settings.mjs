// POST /.netlify/functions/settings
// Switches for how the app behaves, kept in the "meta" store under
// "settings". Admin only.
//
// Body: { action: "get" } -> { settings }
//       { action: "set", autoInvoice: true|false } -> { settings }
//
//   autoInvoice - email the invoice as soon as a customer confirms a
//                 standard booking (lib-invoice.mjs). On unless turned off.
//   autoMileage - log a delivery or pickup's round-trip miles on Finance
//                 when it's marked done (lib-mileage.mjs). On unless off.
//   autoPaymentEmail - email the payment reminder on the morning it comes
//                 due (lib-payment-reminder.mjs). On unless off.
//   weeklySummary - the Monday summary email (weekly-summary.mjs). On unless off.
//
// Lost totes (lost-totes.mjs), saved with the same "set" action:
//   lostToteLink  - the Stripe payment link customers pay lost totes with
//   lostToteFee   - replacement cost per tote, in dollars (sets the default total)
//   lostDollyFee  - replacement cost per dolly, in dollars
//
// { action: "send-weekly" } emails the Monday summary right away (lib-weekly.mjs).
// { action: "recipients" } -> { recipients: { morning, weekly, copies } }
// { action: "set-recipients", kind, emails: [...] } saves one list (lib-recipients.mjs).

import { getStore } from "@netlify/blobs";
import { isAdmin } from "./lib-auth.mjs";
import { sendWeeklySummary } from "./lib-weekly.mjs";
import { getAllRecipients, setRecipients } from "./lib-recipients.mjs";

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
export const DEFAULTS = { autoInvoice: true, autoMileage: true, autoPaymentEmail: true, weeklySummary: true };

export async function getSettings() {
  let saved = {};
  try { saved = (await getStore({ name: "meta", consistency: "strong" }).get("settings", { type: "json" })) || {}; } catch {}
  return { ...DEFAULTS, ...saved };
}

export default async (request) => {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  let body;
  try { body = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
  if (!isAdmin(request, body)) return json({ error: "Unauthorized" }, 401);

  const settings = await getSettings();
  if (body.action === "get") return json({ settings });
  if (body.action === "recipients") return json({ recipients: await getAllRecipients() });
  if (body.action === "set-recipients") {
    const r = await setRecipients(body.kind, body.emails);
    return r.ok ? json({ recipients: r.recipients }) : json({ error: r.error }, 400);
  }
  if (body.action === "send-weekly") {
    const r = await sendWeeklySummary();
    return r.ok ? json({ ok: true, totals: r.totals }) : json({ error: "The email didn't send. Try again in a minute." }, 502);
  }
  if (body.action !== "set") return json({ error: "Unknown action" }, 400);
  for (const k of Object.keys(DEFAULTS)) if (typeof body[k] === "boolean") settings[k] = body[k];
  if (body.lostToteLink !== undefined) {
    const link = String(body.lostToteLink || "").trim();
    if (link && !/^https:\/\/([a-z0-9-]+\.)?stripe\.com\/\S+$/i.test(link)) return json({ error: "That doesn't look like a Stripe payment link (https://buy.stripe.com/...)." }, 400);
    settings.lostToteLink = link;
  }
  for (const k of ["lostToteFee", "lostDollyFee"]) {
    if (body[k] === undefined) continue;
    const raw = String(body[k] ?? "").replace(/[^0-9.]/g, "");
    const n = raw === "" ? null : Math.round(Number(raw) * 100) / 100;
    if (n !== null && (!Number.isFinite(n) || n < 0 || n > 10000)) return json({ error: "Fees must be a dollar amount." }, 400);
    settings[k] = n;
  }
  await getStore({ name: "meta", consistency: "strong" }).setJSON("settings", settings);
  return json({ settings });
};
