// Lost totes: the customer emails for a lost tote charge (see
// lost-totes.mjs for how a charge is recorded, and lib-reminders.mjs for
// the texts and the shape of rental.lostCharge).
//
//   notice   - sent when the charge is recorded ("Email the customer now")
//              or from the Email button: what's missing, the total, Pay now
//   reminder - 5 days after the first text or email, if still unpaid. Sent
//              by the morning run (lib-digest.mjs) when the Automation
//              switch "Email payment reminders" is on, or from the button
//   receipt  - when the payment comes in (stripe-webhook.mjs)
//
// Env vars: RESEND_API_KEY, RESEND_FROM

import { getStore } from "@netlify/blobs";
import { getRecipients } from "./lib-recipients.mjs";
import { emailLayout, heading, pill, detailsCard, button, contactLine, escapeHtml, htmlToText } from "./lib-email.mjs";
import { computeReminders, lostChargeSummary, lostMoney, lostPayLink, lostPaidSoFar, lostBalance, lostQuantityHint, todayInOklahoma } from "./lib-reminders.mjs";
import { getSettings } from "./settings.mjs";

const FROM_FALLBACK = "Ready Tote Oklahoma <booking@readytoteokc.com>";
const OWNER_EMAIL = "readytoteok@gmail.com";

const rentalsStore = () => getStore({ name: "rentals", consistency: "strong" });

// Why the email can't go out, or null
export function lostEmailProblem(rental) {
  const lc = rental.lostCharge;
  if (!lc) return "No lost totes recorded on this rental";
  if (!rental.email) return "This rental has no email on file";
  if (!lc.customLink && !lc.link) return "No payment link on this charge";
  return null;
}

function rowsFor(rental) {
  const lc = rental.lostCharge;
  const each = (n, fee, one, many) => n ? [`${n === 1 ? one : many} not returned`, `${n}${fee ? ` &times; ${escapeHtml(lostMoney(fee))}` : ""}`] : null;
  return [
    ["Rental", escapeHtml(rental.package || "Tote rental")],
    each(lc.totes, lc.toteFee, "Tote", "Totes"),
    each(lc.dollies, lc.dollyFee, "Dolly", "Dollies"),
    lc.note ? ["Note", escapeHtml(lc.note)] : null,
    lostPaidSoFar(lc) ? ["Charge", escapeHtml(lostMoney(lc.amount))] : null,
    lostPaidSoFar(lc) ? ["Paid so far", escapeHtml(lostMoney(lostPaidSoFar(lc)))] : null,
  ];
}

// kind: "notice" | "reminder". Records emailedAt / reminderEmailedAt on the
// charge. Returns { ok } or { ok: false, status, error }.
export async function emailLostCharge(key, rental, kind = "notice") {
  const problem = lostEmailProblem(rental);
  if (problem) return { ok: false, status: 400, error: problem };
  const lc = rental.lostCharge;
  const first = escapeHtml((rental.name || "there").split(" ")[0]);
  const what = escapeHtml(lostChargeSummary(lc));
  const total = escapeHtml(lostMoney(lostBalance(lc)));
  const qty = lostQuantityHint(lc);
  const reminder = kind === "reminder" || lostPaidSoFar(lc) > 0;

  const html = emailLayout({
    preheader: reminder ? `Reminder: ${lostMoney(lostBalance(lc))} still owed for items not returned.` : `${lostChargeSummary(lc)} from your rental didn't come back.`,
    body: `
            ${heading(reminder ? `A quick reminder, ${first}` : `About your returned totes, ${first}`, {
              badge: pill(reminder ? "Still open" : "Items not returned", "gold"),
              lead: reminder
                ? (lostPaidSoFar(lc) ? `Thanks for your payment of ${escapeHtml(lostMoney(lostPaidSoFar(lc)))}. There's ${total} still owed for the ${what} that didn't come back from your rental.` : `We haven't received payment yet for the ${what} that didn't come back from your rental.`)
                : `Thanks again for renting with us! When we checked your totes back in, we came up ${what} short. Per our rental terms, items that aren't returned are charged at replacement cost.`,
            })}
            ${detailsCard({ label: "Replacement charge", rows: rowsFor(rental), total: ["Total due", total] })}
            ${button(lostPayLink(rental), "Pay now", { note: `Secure payment by Stripe${qty ? `. On the payment page, set the quantity to ${qty}.` : ""}` })}
            <p style="margin:0; font-size:14px; line-height:1.6; color:#6B6259; text-align:center;"><strong style="color:#1E1B18;">Found them?</strong> Just reply and we'll come pick them up instead. No charge.</p>
            ${contactLine("Questions about this charge?")}`,
  });

  const resp = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: process.env.RESEND_FROM || FROM_FALLBACK,
      to: [rental.email],
      bcc: await getRecipients("copies"),   // App & alerts → Who gets emails
      reply_to: OWNER_EMAIL,
      subject: reminder ? "Reminder: totes not returned | Ready Tote Oklahoma" : "Totes not returned from your rental | Ready Tote Oklahoma",
      html,
      text: htmlToText(html),
    }),
  });
  if (!resp.ok) {
    const errText = await resp.text();
    console.error("Resend API error (lost totes):", resp.status, errText);
    return { ok: false, status: 502, error: errText };
  }

  // Record it on the charge (re-read first so nothing saved meanwhile is lost)
  try {
    const store = rentalsStore();
    const fresh = (await store.get(key, { type: "json" })) || rental;
    if (fresh.lostCharge) {
      const now = new Date().toISOString();
      fresh.lostCharge = { ...fresh.lostCharge, ...(reminder ? { reminderEmailedAt: now } : { emailedAt: fresh.lostCharge.emailedAt || now, lastEmailedAt: now }) };
      const { key: _k, ...rest } = fresh;
      await store.setJSON(key, rest);
    }
  } catch (e) {
    console.error("Lost totes: email sent but not recorded:", e.message);
  }
  return { ok: true };
}

// Thank-you when the lost tote charge is paid (stripe-webhook.mjs)
export async function emailLostPaidReceipt(rental, amountText, toEmail) {
  const to = toEmail || rental.email;
  if (!to) return false;
  const lc = rental.lostCharge || {};
  const due = lostBalance(lc);
  const first = escapeHtml((rental.name || "there").split(" ")[0]);
  const html = emailLayout({
    preheader: due > 0 ? `Payment received. ${lostMoney(due)} still owed.` : "Payment received. Thank you!",
    body: `
            ${heading(`Thank you, ${first}`, {
              badge: pill("Paid", "green"),
              lead: `We received your payment${amountText ? ` of <strong style="color:#1E1B18;">${escapeHtml(amountText)}</strong>` : ""} for the ${escapeHtml(lostChargeSummary(lc))} that didn't come back. ${due > 0 ? `There's <strong style="color:#1E1B18;">${escapeHtml(lostMoney(due))}</strong> still owed. You can pay it below.` : "You're all settled up."}`,
            })}
            ${detailsCard({ label: "Replacement charge", rows: rowsFor(rental), total: due > 0 ? ["Still owed", escapeHtml(lostMoney(due))] : ["Paid", escapeHtml(lostMoney(lostPaidSoFar(lc)))] })}
            ${due > 0 ? button(lostPayLink(rental), "Pay the rest", { note: `Secure payment by Stripe${lostQuantityHint(lc) ? `. On the payment page, set the quantity to ${lostQuantityHint(lc)}.` : ""}` }) : ""}
            <p style="margin:18px 0 0; font-size:14px; line-height:1.6; color:#6B6259; text-align:center;">Thanks for renting with Ready Tote Oklahoma. We'd love to help with your next move!</p>
            ${contactLine("Questions?")}`,
  });
  const resp = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: process.env.RESEND_FROM || FROM_FALLBACK,
      to: [to],
      bcc: await getRecipients("copies"),
      reply_to: OWNER_EMAIL,
      subject: due > 0 ? "Payment received, balance still owed | Ready Tote Oklahoma" : "Payment received, thank you | Ready Tote Oklahoma",
      html,
      text: htmlToText(html),
    }),
  });
  if (!resp.ok) console.error("Resend API error (lost totes receipt):", resp.status, await resp.text());
  return resp.ok;
}

// Morning run: email each lost tote reminder that came due today (or
// yesterday, in case a run was missed) and hasn't been emailed yet. Same
// Automation switch as invoice payment reminders. Returns [{ key, name }].
export async function autoLostReminders(rentals, sentFlags) {
  if (!(await getSettings()).autoPaymentEmail) return [];
  const today = todayInOklahoma();
  const d = new Date(today + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() - 1);
  const yesterday = d.toISOString().slice(0, 10);
  const due = computeReminders(rentals, "", sentFlags, {}).lostReminder
    .filter((r) => r.dueDate >= yesterday && !r.lostCharge.reminderEmailedAt && !lostEmailProblem(r));
  const sent = [];
  for (const r of due) {
    const res = await emailLostCharge(r.key, r, "reminder");
    if (res.ok) sent.push({ key: r.key, name: r.name || "" });
  }
  return sent;
}
