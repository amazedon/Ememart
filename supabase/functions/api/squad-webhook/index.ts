// supabase/functions/squad-webhook/index.ts
// FUNCTION NAME (type this exactly in Supabase): squad-webhook
// Settings: turn Verify JWT OFF (Squad does not send a Supabase login; the HMAC signature is the authentication).
// Squad dashboard webhook URL: https://jjiiuwhybqagorygfarh.supabase.co/functions/v1/squad-webhook
// This one file is complete: it already contains the shared helper code. Paste all of it.

import { createClient } from "npm:@supabase/supabase-js@2.45.4";

export const corsHeaders = {
  "Access-Control-Allow-Origin": Deno.env.get("ALLOWED_ORIGIN") ?? "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
};

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// Service-role client: bypasses RLS. Only ever used on the server, after we have checked who the caller is.
export const admin = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false, autoRefreshToken: false } },
);

export function env(name: string): string {
  const v = Deno.env.get(name);
  if (!v) throw new Error(`Missing secret: ${name}`);
  return v;
}

// ---------- Email through Termii ----------
// Every email goes into the email_outbox table first, is sent straight away, and is retried by the jobs function if Termii is down.
// Secrets needed: TERMII_API_KEY (and optionally TERMII_BASE_URL). Template IDs and the on/off switch live in app_settings key "email".
const money = (kobo: number) => "₦" + (Number(kobo) / 100).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const lagosNow = () => new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Lagos", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date());
const shortRef = (id: string) => String(id).slice(0, 8).toUpperCase();
const EMAIL_VAR_DEFAULTS: Record<string, string> = { amount: "-", order_ref: "-", bank: "-", code: "-", reason: "-", other_party: "-", status: "-", fee: "-" };

export async function queueEmail(userId: string, template: string, vars: Record<string, string> = {}) {
  try {
    const { data } = await admin.from("email_outbox").insert({ user_id: userId, template, vars: { date_time: lagosNow(), ...vars } }).select("id").single();
    if (data) await sendOutboxEmail(Number(data.id));
  } catch (e) { console.error("queueEmail failed", e); }
}

export async function sendOutboxEmail(id: number): Promise<boolean> {
  try {
    const { data: row } = await admin.from("email_outbox").select("*").eq("id", id).eq("status", "pending").maybeSingle();
    if (!row) return false;
    const key = Deno.env.get("TERMII_API_KEY");
    const { data: s } = await admin.from("app_settings").select("value").eq("key", "email").maybeSingle();
    const cfg: any = s?.value;
    if (!key || !cfg?.enabled || !cfg?.config_id) return false;               // not set up yet: it waits in the outbox
    // claim it, so two workers never send the same email
    const { data: claimed } = await admin.from("email_outbox").update({ attempts: row.attempts + 1 })
      .eq("id", id).eq("status", "pending").eq("attempts", row.attempts).select("id");
    if (!claimed?.length) return false;
    const fail = async (msg: string) => {
      await admin.from("email_outbox").update({ last_error: msg.slice(0, 300), status: row.attempts + 1 >= 5 ? "failed" : "pending" }).eq("id", id);
      return false;
    };
    const templateId = cfg.templates?.[row.template];
    if (!templateId) return await fail("No template ID for " + row.template);
    const { data: u } = await admin.auth.admin.getUserById(row.user_id);
    const to = u?.user?.email;
    if (!to) return await fail("User has no email");
    const { data: p } = await admin.from("profiles").select("full_name").eq("id", row.user_id).maybeSingle();
    const variables: Record<string, string> = { ...EMAIL_VAR_DEFAULTS, name: String(p?.full_name || "there").split(" ")[0], date_time: lagosNow() };
    for (const [k, v] of Object.entries(row.vars ?? {})) variables[k] = String(v);
    const base = (Deno.env.get("TERMII_BASE_URL") ?? "https://v4.api.termii.com").replace(/\/+$/, "");
    const res = await fetch(`${base}/api/templates/send-email`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_key: key, email: to, subject: cfg.subjects?.[row.template] ?? "Ememart", email_configuration_id: cfg.config_id, template_id: templateId, variables }),
    });
    const out: any = await res.json().catch(() => ({}));
    if (!res.ok || (out.code && out.code !== "ok")) return await fail(`Termii ${res.status}: ${out.message ?? JSON.stringify(out)}`);
    await admin.from("email_outbox").update({ status: "sent", sent_at: new Date().toISOString(), last_error: null }).eq("id", id);
    return true;
  } catch (e) { console.error("sendOutboxEmail failed", e); return false; }
}

// Sends whatever is waiting (used right after an order is released or refunded, and by the jobs function as the retry).
export async function flushEmails(limit = 20) {
  try {
    const { data } = await admin.from("email_outbox").select("id").eq("status", "pending").lt("attempts", 5).order("id").limit(limit);
    for (const r of data ?? []) await sendOutboxEmail(Number(r.id));
  } catch (e) { console.error("flushEmails failed", e); }
}

export async function notify(
  userId: string, kind: string, title: string, body: string, data: Record<string, unknown> = {},
) {
  await admin.from("notifications").insert({ user_id: userId, kind, title, body, data, pushed_at: new Date().toISOString() });
  await sendPush(userId, title, body, data);
}

// ---- Web push ----------------------------------------------------------------------------
// The sending keys are created once, on first use, and kept in the push_vapid table (no one can read it but the
// server). The app fetches the public half from GET /push/key. Nothing to paste or set up.
let _vapid: { pub: string; priv: string } | null = null;
async function vapidKeys(webpush: any): Promise<{ pub: string; priv: string }> {
  if (_vapid) return _vapid;
  let { data } = await admin.from("push_vapid").select("public_key, private_key").eq("id", 1).maybeSingle();
  if (!data) {
    const k = webpush.generateVAPIDKeys();
    await admin.from("push_vapid").upsert({ id: 1, public_key: k.publicKey, private_key: k.privateKey }, { onConflict: "id", ignoreDuplicates: true });
    ({ data } = await admin.from("push_vapid").select("public_key, private_key").eq("id", 1).single());
  }
  _vapid = { pub: data!.public_key, priv: data!.private_key };
  return _vapid;
}
async function sendPush(userId: string, title: string, body: string, data: Record<string, unknown>) {
  try {
    const { data: subs } = await admin.from("push_subscriptions").select("endpoint, p256dh, auth").eq("user_id", userId);
    if (!subs?.length) return;
    const webpush = (await import("npm:web-push@3.6.7")).default;
    const k = await vapidKeys(webpush);
    webpush.setVapidDetails("mailto:" + (Deno.env.get("SUPPORT_EMAIL") ?? "help@ememart.com"), k.pub, k.priv);
    const payload = JSON.stringify({ title, body: body.slice(0, 180), url: "/app.html", tag: String((data as any)?.order_id ?? (data as any)?.kind ?? "ememart"), data });
    await Promise.all(subs.map(async (s: any) => {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 86400, urgency: "high" });
        await admin.from("push_subscriptions").update({ last_used: new Date().toISOString() }).eq("endpoint", s.endpoint);
      } catch (e: any) {
        if (e?.statusCode === 404 || e?.statusCode === 410) await admin.from("push_subscriptions").delete().eq("endpoint", s.endpoint);
        else console.error("push send failed", e?.statusCode, e?.body ?? e?.message);
      }
    }));
  } catch (e) { console.error("push failed", e); }
}

export async function audit(actor: string | null, action: string, target: string, detail: unknown = {}) {
  await admin.from("audit_log").insert({ actor_id: actor, action, target, detail });
}

const enc = new TextEncoder();
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function aesKey(): Promise<CryptoKey> {
  // ENCRYPTION_KEY = base64 of 32 random bytes:  openssl rand -base64 32
  return crypto.subtle.importKey("raw", unb64(env("ENCRYPTION_KEY")), "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encrypt(plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(), enc.encode(plain)));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv); out.set(ct, iv.length);
  return b64(out);
}

export async function decrypt(token: string): Promise<string> {
  const raw = unb64(token);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12) }, await aesKey(), raw.slice(12));
  return new TextDecoder().decode(pt);
}

async function pbkdf2(pin: string, salt: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", enc.encode(pin), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations: 100_000 }, k, 256));
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export async function hashPin(pin: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2$${b64(salt)}$${b64(await pbkdf2(pin, salt))}`;
}

export async function verifyPinHash(pin: string, stored: string): Promise<boolean> {
  const [, salt, hash] = stored.split("$");
  return timingSafeEqual(b64(await pbkdf2(pin, unb64(salt))), hash);
}

export async function hmacSha512Hex(secret: string, message: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(message)));
  return [...sig].map((x) => x.toString(16).padStart(2, "0")).join("");
}

// Sandbox by default. For live set the secret SQUAD_BASE_URL=https://api-d.squadco.com
const base = () => Deno.env.get("SQUAD_BASE_URL") ?? "https://sandbox-api-d.squadco.com";

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(base() + path, {
    method,
    headers: { Authorization: `Bearer ${env("SQUAD_SECRET_KEY")}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data: any = null;
  try { data = await res.json(); } catch { /* non-JSON error body */ }
  return { httpStatus: res.status, data };
}

/** Hosted checkout for wallet funding. amount in kobo. */
export async function initiatePayment(p: {
  ref: string; email: string; amountKobo: number; name?: string; callbackUrl?: string;
}) {
  const r = await call("POST", "/transaction/initiate", {
    email: p.email, amount: p.amountKobo, currency: "NGN", initiate_type: "inline",
    transaction_ref: p.ref, customer_name: p.name, callback_url: p.callbackUrl,
    payment_channels: ["card", "bank", "transfer", "ussd"],
  });
  const url = r.data?.data?.checkout_url as string | undefined;
  if (!url) throw new Error(`Squad initiate failed (${r.httpStatus}): ${r.data?.message ?? "no message"}`);
  return url;
}

/** Ask Squad directly whether a payment really succeeded (never trust the webhook body alone). */
export async function verifyPayment(ref: string): Promise<{ success: boolean; amountKobo: number }> {
  const r = await call("GET", `/transaction/verify/${encodeURIComponent(ref)}`);
  const d = r.data?.data;
  const ok = r.httpStatus === 200 && String(d?.transaction_status ?? "").toLowerCase() === "success";
  return { success: ok, amountKobo: Number(d?.transaction_amount ?? d?.amount ?? 0) };
}

export async function lookupAccount(bankCode: string, accountNumber: string) {
  const r = await call("POST", "/payout/account/lookup", { bank_code: bankCode, account_number: accountNumber });
  const name = r.data?.data?.account_name as string | undefined;
  if (!name) throw new Error("Account not found");
  return name;
}

export const transferRef = (withdrawalId: string) =>
  `${env("SQUAD_MERCHANT_ID")}_${withdrawalId.replaceAll("-", "")}`; // reference must start with merchant id

export async function transfer(p: {
  ref: string; amountKobo: number; bankCode: string; accountNumber: string; accountName: string; remark: string;
}) {
  return call("POST", "/payout/transfer", {
    transaction_reference: p.ref, amount: String(p.amountKobo), bank_code: p.bankCode,
    account_number: p.accountNumber, account_name: p.accountName, currency_id: "NGN", remark: p.remark,
  });
}

export const requeryTransfer = (ref: string) => call("POST", "/payout/requery", { transaction_reference: ref });

/** Funding fee the Customer pays (set in the admin dashboard). Never more than the amount minus 1 kobo. */
export function fundingFee(cfg: any, kind: "transfer" | "checkout", amountKobo: number): number {
  const c = cfg?.[kind] ?? {};
  let fee = Math.round(amountKobo * (Number(c.percent_bps) || 0) / 10000) + (Number(c.flat_kobo) || 0);
  const cap = Number(c.cap_kobo) || 0;
  if (cap > 0 && fee > cap) fee = cap;
  return Math.max(0, Math.min(fee, amountKobo - 1));
}
export async function getFundingFees() {
  const { data } = await admin.from("app_settings").select("value").eq("key", "funding_fees").maybeSingle();
  return (data?.value ?? {}) as any;
}

/** First-deposit bonus (admin Settings -> Promotions). Off by default. One bonus per Customer, ever. Returns kobo given. */
export async function applyDepositBonus(userId: string, grossKobo: number, ref: string): Promise<number> {
  const { data } = await admin.from("app_settings").select("value").eq("key", "promos").maybeSingle();
  const c = data?.value?.deposit_bonus;
  if (!c?.enabled) return 0;
  const bonus = Number(c.bonus_kobo) || 0;
  if (bonus <= 0 || grossKobo < (Number(c.min_kobo) || 0)) return 0;
  const idem = `depbonus:${userId}`;
  const { data: had } = await admin.from("ledger_entries").select("id").eq("idempotency_key", idem).maybeSingle();
  if (had) return 0;   // already received it once
  const r = await admin.rpc("ledger_post", { p_user: userId, p_amount: bonus, p_kind: "adjustment", p_ref: ref, p_idem: idem, p_meta: { reason: "first_deposit_bonus" } });
  return r.error ? 0 : bonus;
}

/** Static virtual account for one customer. The BVN is sent to Squad and never stored by Ememart. */
export async function createVirtualAccount(p: {
  customerId: string; firstName: string; lastName: string; mobile: string; email?: string | null;
  bvn: string; dob: string; gender: string; address: string;
}) {
  const body: Record<string, unknown> = {
    customer_identifier: p.customerId, first_name: p.firstName, last_name: p.lastName, mobile_num: p.mobile,
    bvn: p.bvn, dob: p.dob, gender: p.gender, address: p.address,
  };
  if (p.email) body.email = p.email;
  const ben = Deno.env.get("SQUAD_BENEFICIARY_ACCOUNT");   // your settlement account, only if Squad asks for it
  if (ben) body.beneficiary_account = ben;
  const r = await call("POST", "/virtual-account", body);
  const d = r.data?.data;
  if (r.httpStatus !== 200 || !d?.virtual_account_number) {
    throw new Error(String(r.data?.message ?? "Could not create the account number"));
  }
  return { accountNumber: String(d.virtual_account_number), bankCode: String(d.bank_code ?? "") };
}

/** Ask Squad for this customer's transactions and find the one named in the webhook (never trust the webhook body alone). */
export async function verifyVaTransaction(customerId: string, ref: string): Promise<{ found: boolean; amountKobo: number; squadFeeKobo: number }> {
  const r = await call("GET", `/virtual-account/customer/transactions/${encodeURIComponent(customerId)}`);
  const list: any[] = Array.isArray(r.data?.data) ? r.data.data : [];
  const t = list.find((x) => String(x.transaction_reference) === ref && String(x.transaction_indicator ?? "C") === "C");
  if (r.httpStatus !== 200 || !t) return { found: false, amountKobo: 0, squadFeeKobo: 0 };
  const principal = Math.round(parseFloat(String(t.principal_amount)) * 100);
  // Squad's own charge on this transfer: its "fee_charged", or the gap between what was sent and what it settled
  let squadFee = Math.round(parseFloat(String(t.fee_charged ?? "0")) * 100);
  if (!(squadFee > 0) && t.settled_amount != null) squadFee = Math.max(0, principal - Math.round(parseFloat(String(t.settled_amount)) * 100));
  return { found: true, amountKobo: principal, squadFeeKobo: Number.isFinite(squadFee) ? squadFee : 0 };
}

/** HMAC-SHA512 signature check. Squad's docs are unclear whether the raw text or re-serialised JSON is signed,
 *  so accept a match on either. */
export async function validWebhookSignature(rawBody: string, header: string | null): Promise<boolean> {
  if (!header) return false;
  const got = header.trim().toLowerCase();
  const secret = env("SQUAD_SECRET_KEY");
  const same = async (msg: string) => timingSafeEqual((await hmacSha512Hex(secret, msg)).toLowerCase(), got);
  if (await same(rawBody)) return true;                                  // v1: the whole body, as received
  try {
    const j = JSON.parse(rawBody);
    if (await same(JSON.stringify(j))) return true;                      // v1: re-serialised
    // v2 and v3 virtual-account webhooks: only six fields, joined with "|"
    const e = j?.Body ?? j;
    if (e?.transaction_reference && e?.virtual_account_number) {
      const parts = [e.transaction_reference, e.virtual_account_number, e.currency, e.principal_amount, e.settled_amount, e.customer_identifier];
      if (await same(parts.map((x) => String(x ?? "")).join("|"))) return true;
    }
  } catch { /* not JSON */ }
  return false;
}

// Squad calls this when a wallet-funding payment succeeds.
// Deploy WITHOUT JWT verification (Squad has no Supabase login):
//   supabase functions deploy squad-webhook --no-verify-jwt

const reply = (status: number, ref: string, msg: string) =>
  new Response(JSON.stringify({ response_code: status, transaction_reference: ref, response_description: msg }), {
    status, headers: { "Content-Type": "application/json" },
  });

// A customer paid into their own account number (static virtual account).
async function handleVirtual(evt: any, ref: string) {
  if (String(evt.transaction_indicator ?? "C") !== "C") return reply(200, ref, "Ignored");
  if (evt.meta?.freeze_transaction_ref) return reply(200, ref, "Frozen transaction, not credited");
  const acct = String(evt.virtual_account_number ?? "");
  const { data: va } = await admin.from("virtual_accounts").select("user_id, customer_identifier").eq("account_number", acct).maybeSingle();
  if (!va) {
    await admin.from("squad_events").update({ processed: true }).eq("event_ref", ref);
    return reply(200, ref, "Not an Ememart account");
  }
  const v = await verifyVaTransaction(String(va.customer_identifier ?? evt.customer_identifier ?? `EME_${va.user_id}`), ref);
  if (!v.found || v.amountKobo <= 0) return reply(500, ref, "Could not confirm payment yet");   // Squad will retry
  // Both fees come out of the money sent: Squad's charge (automatic) and Ememart's own fee (set in admin).
  const ememartFee = fundingFee(await getFundingFees(), "transfer", v.amountKobo);
  const fee = Math.min(v.amountKobo - 1, ememartFee + v.squadFeeKobo);
  const sender = String(evt.sender_name ?? "").trim();
  const detail = {
    method: "dedicated_account", title: "Wallet funding – Dedicated account", from: sender || null,
    amount_sent_kobo: v.amountKobo, fee_kobo: fee, squad_fee_kobo: v.squadFeeKobo, ememart_fee_kobo: ememartFee,
    credited_kobo: v.amountKobo - fee, status: "Credited",
  };
  const { error } = await admin.rpc("ledger_post", {
    p_user: va.user_id, p_amount: v.amountKobo, p_kind: "funding", p_ref: ref, p_idem: `vafund:${ref}`, p_meta: detail,
  });
  if (error) { console.error(error); return reply(500, ref, "Credit failed"); }
  if (fee > 0) {
    const fe = await admin.rpc("ledger_post", { p_user: va.user_id, p_amount: -fee, p_kind: "fee", p_ref: ref, p_idem: `vafee:${ref}`, p_meta: { ...detail, title: "Fee – Dedicated account funding" } });
    if (fe.error) { console.error(fe.error); return reply(500, ref, "Fee failed"); }   // Squad retries; the credit above is not repeated
  }
  await admin.from("squad_events").update({ processed: true }).eq("event_ref", ref);
  const naira = (k: number) => "₦" + (k / 100).toLocaleString();
  const bonus = await applyDepositBonus(va.user_id, v.amountKobo, ref);
  await notify(va.user_id, "wallet_funded", "Wallet funded", (fee > 0
    ? `${naira(v.amountKobo)} received by bank transfer. Funding fee ${naira(fee)}. ${naira(v.amountKobo - fee)} added to your wallet.`
    : `${naira(v.amountKobo)} has been added by bank transfer.`) + (bonus > 0 ? ` Bonus ${naira(bonus)} added.` : ""), { ref });
  await queueEmail(va.user_id, "wallet_funded", { amount: money(v.amountKobo - fee), fee: money(fee) });
  return reply(200, ref, "Success");
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const raw = await req.text();                       // signature is over the raw body, so read it as text first
  const sig = req.headers.get("x-squad-encrypted-body") ?? req.headers.get("x-squad-signature");
  if (!(await validWebhookSignature(raw, sig))) return new Response("Invalid signature", { status: 401 });

  let evt: any;
  try { evt = JSON.parse(raw); } catch { return reply(400, "", "Bad JSON"); }
  const ref: string = evt.TransactionRef ?? evt.Body?.transaction_ref ?? evt.transaction_reference ?? "";
  if (!ref) return reply(400, "", "No reference");
  if (evt.Event && evt.Event !== "charge_successful") return reply(200, ref, "Ignored"); // only funding events matter

  // Idempotency: one row per reference
  const ins = await admin.from("squad_events").insert({ event_ref: ref, event_type: evt.Event ?? "unknown", payload: evt });
  if (ins.error) {
    const { data: ex } = await admin.from("squad_events").select("processed").eq("event_ref", ref).maybeSingle();
    if (ex?.processed) return reply(200, ref, "Already processed");
  }

  if (evt.virtual_account_number || String(evt.channel ?? "") === "virtual-account") return await handleVirtual(evt, ref);
  const { data: intent } = await admin.from("funding_intents").select("*").eq("ref", ref).maybeSingle();
  if (!intent) return reply(200, ref, "Not a wallet funding payment");
  if (intent.status === "success") return reply(200, ref, "Already processed");

  // Never trust the webhook body alone: ask Squad whether this payment really succeeded.
  const v = await verifyPayment(ref);
  if (!v.success) return reply(500, ref, "Could not confirm payment yet"); // Squad will retry
  // The customer pays Squad's charge on top, so paying MORE than the amount we asked for is normal. Paying less is not.
  if (!(v.amountKobo > 0) || v.amountKobo < Number(intent.amount_kobo)) {   // an unknown or missing amount is never accepted
    await admin.from("funding_intents").update({ status: "failed" }).eq("ref", ref);
    console.error("Amount mismatch", ref, v.amountKobo, intent.amount_kobo);
    return reply(200, ref, "Amount mismatch flagged for review");
  }

  const { error } = await admin.rpc("ledger_post", {
    p_user: intent.user_id, p_amount: Number(intent.amount_kobo), p_kind: "funding", p_ref: ref, p_idem: `fund:${ref}`,
  });
  if (error) { console.error(error); return reply(500, ref, "Credit failed"); }
  const fee = Number(intent.fee_kobo ?? 0);
  if (fee > 0) {
    const fe = await admin.rpc("ledger_post", { p_user: intent.user_id, p_amount: -fee, p_kind: "fee", p_ref: ref, p_idem: `fundfee:${ref}` });
    if (fe.error) { console.error(fe.error); return reply(500, ref, "Fee failed"); }
  }
  await admin.from("funding_intents").update({ status: "success" }).eq("ref", ref);
  await admin.from("squad_events").update({ processed: true }).eq("event_ref", ref);
  const nr = (k: number) => "₦" + (k / 100).toLocaleString();
  const bonus = await applyDepositBonus(intent.user_id, Number(intent.amount_kobo), ref);
  await notify(intent.user_id, "wallet_funded", "Wallet funded", (fee > 0
    ? `${nr(Number(intent.amount_kobo))} paid. Funding fee ${nr(fee)}. ${nr(Number(intent.amount_kobo) - fee)} added to your wallet.`
    : `${nr(Number(intent.amount_kobo))} has been added.`) + (bonus > 0 ? ` Bonus ${nr(bonus)} added.` : ""), { ref });
  await queueEmail(intent.user_id, "wallet_funded", { amount: money(Number(intent.amount_kobo) - fee), fee: money(fee) });
  return reply(200, ref, "Success");
});
