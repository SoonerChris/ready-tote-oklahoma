// POST /.netlify/functions/lost-totes
// Totes (and dollies) a customer didn't return: the charge on the rental,
// the stock it takes out of Inventory, and the customer emails.
// Admin only (signed-in session, see lib-auth.mjs).
//
// Body: { action, key, ... } where key is the rental's blob key.
//   record { totes, dollies, amount?, note?, emailNow? }
//          Saves rental.lostCharge (shape in lib-reminders.mjs), logs the
//          missing stock on Inventory as "lost" against the rental, and
//          emails the customer when emailNow is set. Recording again
//          updates the counts and amount (same pay reference).
//          amount defaults to totes x lostToteFee + dollies x lostDollyFee
//          (settings.mjs); the pay link is the lostToteLink setting.
//   email  { kind: "notice" | "reminder" }   send or resend the email
//   paid   { paid: true|false }   the rest paid outside Stripe (cash, Venmo),
//          or undo (card payments stay; only what was marked by hand goes)
//   waive  { waived: true|false, reason? }   let it go, or undo
//   clear  {}   they came back after all: removes the charge and gives the
//               stock back to Inventory
//
// Stripe payments are matched by stripe-webhook.mjs (client_reference_id);
// a payment for less than what's owed is kept and the rest stays owed.
// record also takes customLink: a Stripe link made for this one charge
// (say, the right quantity already set), used instead of the shared link.

import { getStore } from "@netlify/blobs";
import { isAdmin } from "./lib-auth.mjs";
import { getSettings } from "./settings.mjs";
import { emailLostCharge } from "./lib-lost.mjs";
import { lostChargeSummary, lostMoney, lostPayments, lostPaidSoFar, lostBalance, settleLostCharge as settle, todayInOklahoma } from "./lib-reminders.mjs";
import { logChange, whoFrom } from "./lib-changes.mjs";

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const wholeNumber = (v) => { const n = Number(v || 0); return Number.isInteger(n) && n >= 0 && n <= 500 ? n : null; };
const round2 = (n) => Math.round(n * 100) / 100;

export default async (request) => {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  let body;
  try { body = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
  if (!isAdmin(request, body)) return json({ error: "Unauthorized" }, 401);
  if (!body.key) return json({ error: "Missing key" }, 400);

  const rentals = getStore({ name: "rentals", consistency: "strong" });
  const rental = await rentals.get(body.key, { type: "json" });
  if (!rental) return json({ error: "Rental not found" }, 404);
  const key = body.key;
  const by = whoFrom(request);
  const save = async (r) => { const { key: _k, ...rest } = r; await rentals.setJSON(key, rest); };
  const event = (text) => logChange({ recordKey: key, kind: "rental", record: rental, by, source: "lost totes", event: text });

  try {
    switch (body.action) {
      case "record": {
        const totes = wholeNumber(body.totes), dollies = wholeNumber(body.dollies);
        if (totes === null || dollies === null) return json({ error: "Counts must be whole numbers." }, 400);
        if (!totes && !dollies) return json({ error: "Enter how many totes or dollies are missing." }, 400);
        const settings = await getSettings();
        const link = String(settings.lostToteLink || "");
        const customLink = String(body.customLink || "").trim();
        if (customLink && !/^https:\/\/([a-z0-9-]+\.)?stripe\.com\/\S+$/i.test(customLink)) return json({ error: "That doesn't look like a Stripe payment link (https://buy.stripe.com/...)." }, 400);
        if (!link && !customLink) return json({ error: "Paste a Stripe link for this charge, or add your lost tote link under App & alerts." }, 400);
        const toteFee = Number(settings.lostToteFee) || 0, dollyFee = Number(settings.lostDollyFee) || 0;
        let amount = body.amount === undefined || body.amount === "" ? round2(totes * toteFee + dollies * dollyFee) : round2(Number(String(body.amount).replace(/[^0-9.]/g, "")));
        if (!Number.isFinite(amount) || amount <= 0) return json({ error: "Enter the amount to charge (or set the fees under App & alerts)." }, 400);
        const prev = rental.lostCharge || null;
        if (prev && prev.paidAt && lostBalance(prev) <= 0) return json({ error: "This charge is already paid. Mark it unpaid first to change it." }, 400);
        if (prev && amount < lostPaidSoFar(prev)) return json({ error: `They've already paid ${lostMoney(lostPaidSoFar(prev))}, so the total can't be less than that.` }, 400);

        const inventoryKeys = await syncInventory(rental, key, { totes, dollies }, prev);
        const now = new Date().toISOString();
        rental.lostCharge = {
          ...(prev || {}),
          totes, dollies, toteFee, dollyFee, amount, link, customLink,
          note: String(body.note || "").trim().slice(0, 200),
          ref: (prev && prev.ref) || "lost_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16),
          recordedAt: (prev && prev.recordedAt) || now,
          updatedAt: now,
          inventoryKeys,
        };
        delete rental.lostCharge.waivedAt; delete rental.lostCharge.waiveReason;
        if (!customLink) delete rental.lostCharge.customLink;
        settle(rental.lostCharge);
        await save(rental);
        await event(`${prev ? "Lost totes updated" : "Lost totes recorded"}: ${lostChargeSummary(rental.lostCharge)}, ${lostMoney(amount)}`);

        let emailed = false, emailError = "";
        if (body.emailNow) {
          const res = await emailLostCharge(key, { ...rental, key }, "notice");
          emailed = res.ok; if (!res.ok) emailError = res.error || "The email didn't send.";
        }
        return json({ ok: true, lostCharge: (await rentals.get(key, { type: "json" })).lostCharge, emailed, emailError});
      }

      case "email": {
        const kind = body.kind === "reminder" ? "reminder" : "notice";
        const res = await emailLostCharge(key, { ...rental, key }, kind);
        if (!res.ok) return json({ error: res.status === 502 ? "The email didn't send. Try again in a minute." : res.error }, res.status);
        await event(kind === "reminder" ? "Lost totes reminder emailed" : "Lost totes email sent");
        return json({ ok: true });
      }

      case "paid": {
        if (!rental.lostCharge) return json({ error: "No lost totes on this rental." }, 400);
        const lc = rental.lostCharge;
        if (body.paid === false) {
          lc.payments = lostPayments(lc).filter((p) => p.via !== "manual");
          delete lc.paidAt; delete lc.paidVia;
          settle(lc);
        } else {
          const due = lostBalance(lc);
          lc.payments = [...lostPayments(lc), ...(due > 0 ? [{ at: new Date().toISOString(), amount: due, via: "manual" }] : [])];
          settle(lc);
        }
        await save(rental);
        await event(body.paid === false ? "Lost totes charge marked unpaid" : `Lost totes charge marked paid (${lostMoney(rental.lostCharge.amount)})`);
        return json({ ok: true, lostCharge: rental.lostCharge });
      }

      case "waive": {
        if (!rental.lostCharge) return json({ error: "No lost totes on this rental." }, 400);
        if (body.waived === false) { delete rental.lostCharge.waivedAt; delete rental.lostCharge.waiveReason; }
        else Object.assign(rental.lostCharge, { waivedAt: new Date().toISOString(), waiveReason: String(body.reason || "").slice(0, 120) });
        await save(rental);
        await event(body.waived === false ? "Lost totes charge reopened" : "Lost totes charge waived");
        return json({ ok: true, lostCharge: rental.lostCharge });
      }

      case "clear": {
        if (!rental.lostCharge) return json({ ok: true });
        await syncInventory(rental, key, { totes: 0, dollies: 0 }, rental.lostCharge);
        const was = lostChargeSummary(rental.lostCharge);
        delete rental.lostCharge;
        await save(rental);
        // The texts start fresh if it's ever recorded again
        try {
          const meta = getStore({ name: "meta", consistency: "strong" });
          const flags = (await meta.get("sentFlags", { type: "json" })) || {};
          delete flags["lostNotice:" + key]; delete flags["lostReminder:" + key];
          await meta.setJSON("sentFlags", flags);
        } catch {}
        await event(`Lost totes removed (${was} came back)`);
        return json({ ok: true });
      }

      default:
        return json({ error: "Unknown action" }, 400);
    }
  } catch (e) {
    console.error("lost-totes failed:", body.action, e.message);
    return json({ error: "Couldn't save that. Try again." }, 502);
  }
};

// Keeps Inventory in step with the charge: the missing totes and dollies are
// logged as "lost" against the rental (marked lostCharge, so they can be
// taken back if the charge changes). Stock already logged as lost for this
// rental by hand on Inventory counts toward it, so nothing is logged twice.
// Returns the keys of the events this charge owns.
async function syncInventory(rental, rentalKey, want, prev) {
  const inv = getStore({ name: "inventory", consistency: "strong" });
  for (const k of (prev && prev.inventoryKeys) || []) await inv.delete(k).catch(() => {});
  const { blobs } = await inv.list();
  const events = (await Promise.all(blobs.map((b) => inv.get(b.key, { type: "json" }).catch(() => null)))).filter(Boolean);
  const byHand = (item) => events.filter((e) => e.rentalKey === rentalKey && e.type === "lost" && !e.lostCharge && (e.item || "tote") === item)
    .reduce((t, e) => t + (Number(e.quantity) || 0), 0);
  const date = todayInOklahoma();
  const keys = [];
  for (const [item, qty] of [["tote", want.totes], ["dolly", want.dollies]]) {
    const missing = qty - byHand(item);
    if (missing <= 0) continue;
    const k = `inv_${date}_${Date.now()}_${item}`;
    await inv.setJSON(k, {
      date, item, type: "lost", quantity: missing,
      note: "Not returned (charged on the rental)",
      rentalKey, rentalName: String(rental.name || "").slice(0, 80), lostCharge: true,
    });
    keys.push(k);
  }
  return keys;
}
