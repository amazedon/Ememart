// supabase/functions/api/index.ts
// FUNCTION NAME (type this exactly in Supabase): api
// Settings: turn Verify JWT OFF.
// Test: https://jjiiuwhybqagorygfarh.supabase.co/functions/v1/api/health
// This one file is complete: it already contains the shared helper code. Paste all of it.

import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { Hono } from "jsr:@hono/hono@4.6.5";
import { z, ZodSchema } from "npm:zod@3.23.8";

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
  await sendPush(userId, title, body, data); // best effort: never blocks or fails the action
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
type PushReport = { devices: number; sent: number; failed: number; errors: string[] };
async function sendPushReport(userId: string, title: string, body: string, data: Record<string, unknown>): Promise<PushReport> {
  const rep: PushReport = { devices: 0, sent: 0, failed: 0, errors: [] };
  try {
    const { data: subs } = await admin.from("push_subscriptions").select("endpoint, p256dh, auth").eq("user_id", userId);
    rep.devices = subs?.length ?? 0;
    if (!subs?.length) return rep;
    const webpush = (await import("npm:web-push@3.6.7")).default;
    const k = await vapidKeys(webpush);
    webpush.setVapidDetails("mailto:" + (Deno.env.get("SUPPORT_EMAIL") ?? "help@ememart.com"), k.pub, k.priv);
    const payload = JSON.stringify({ title, body: body.slice(0, 180), url: "/app.html", tag: String((data as any)?.order_id ?? (data as any)?.kind ?? "ememart"), data });
    await Promise.all(subs.map(async (s: any) => {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 86400, urgency: "high" });
        rep.sent++;
        await admin.from("push_subscriptions").update({ last_used: new Date().toISOString() }).eq("endpoint", s.endpoint);
      } catch (e: any) {
        rep.failed++;
        if (e?.statusCode === 404 || e?.statusCode === 410) await admin.from("push_subscriptions").delete().eq("endpoint", s.endpoint);
        else { rep.errors.push(String(e?.statusCode ?? "") + " " + String(e?.body ?? e?.message ?? "").slice(0, 120)); console.error("push send failed", e?.statusCode, e?.body ?? e?.message); }
      }
    }));
  } catch (e) { rep.errors.push(String((e as Error)?.message ?? e).slice(0, 160)); console.error("push failed", e); }
  return rep;
}
async function sendPush(userId: string, title: string, body: string, data: Record<string, unknown>) {
  await sendPushReport(userId, title, body, data);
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
  ref: string; email: string; amountKobo: number; name?: string; callbackUrl?: string; passCharge?: boolean;
}) {
  const r = await call("POST", "/transaction/initiate", {
    email: p.email, amount: p.amountKobo, currency: "NGN", initiate_type: "inline",
    transaction_ref: p.ref, customer_name: p.name, callback_url: p.callbackUrl,
    payment_channels: ["card", "bank", "transfer", "ussd"],
    pass_charge: p.passCharge === true,   // true = Squad adds its own charge on top, so the customer pays it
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

/** Thrown when Squad itself could not answer (key, permission or service problem), as opposed to "no such account". */
export class LookupUnavailable extends Error {}
export async function lookupAccount(bankCode: string, accountNumber: string) {
  const r = await call("POST", "/payout/account/lookup", { bank_code: bankCode, account_number: accountNumber });
  const name = r.data?.data?.account_name as string | undefined;
  if (name) return name;
  // The real reason goes to the function logs so it can be fixed; the customer gets a plain message.
  console.error("squad account lookup failed", r.httpStatus, JSON.stringify(r.data ?? null).slice(0, 300));
  if (r.httpStatus === 401 || r.httpStatus === 403 || r.httpStatus >= 500 || r.httpStatus === 0) throw new LookupUnavailable(`Squad ${r.httpStatus}`);
  throw new Error("Account not found");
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

/** Static virtual account for one customer. The BVN is sent to Squad and never stored by Ememart. */
export async function createVirtualAccount(p: {
  customerId: string; firstName: string; middleName?: string; lastName: string; mobile: string; email?: string | null;
  bvn: string; dob: string; gender: string; address: string;
}) {
  const body: Record<string, unknown> = {
    customer_identifier: p.customerId, first_name: p.firstName, last_name: p.lastName, mobile_num: p.mobile,
    bvn: p.bvn, dob: p.dob, gender: p.gender, address: p.address,
  };
  if (p.middleName) body.middle_name = p.middleName;
  if (p.email) body.email = p.email;
  const ben = Deno.env.get("SQUAD_BENEFICIARY_ACCOUNT");   // your settlement account, only if Squad asks for it
  if (ben) body.beneficiary_account = ben;
  const r = await call("POST", "/virtual-account", body);
  const d = r.data?.data;
  if (r.httpStatus !== 200 || !d?.virtual_account_number) {
    console.error("squad virtual account failed", r.httpStatus, String(r.data?.message ?? ""));   // reason only, never the request (it holds the BVN)
    throw Object.assign(new Error(String(r.data?.message ?? "Could not create the account number")), { squadStatus: r.httpStatus });
  }
  return { accountNumber: String(d.virtual_account_number), bankCode: String(d.bank_code ?? "") };
}

/** Ask Squad for this customer's transactions and find the one named in the webhook (never trust the webhook body alone). */
export async function verifyVaTransaction(customerId: string, ref: string): Promise<{ found: boolean; amountKobo: number }> {
  const r = await call("GET", `/virtual-account/customer/transactions/${encodeURIComponent(customerId)}`);
  const list: any[] = Array.isArray(r.data?.data) ? r.data.data : [];
  const t = list.find((x) => String(x.transaction_reference) === ref && String(x.transaction_indicator ?? "C") === "C");
  if (r.httpStatus !== 200 || !t) return { found: false, amountKobo: 0 };
  return { found: true, amountKobo: Math.round(parseFloat(String(t.principal_amount)) * 100) };
}

/** HMAC-SHA512 signature check. Squad's docs are unclear whether the raw text or re-serialised JSON is signed,
 *  so accept a match on either. */
export async function validWebhookSignature(rawBody: string, header: string | null): Promise<boolean> {
  if (!header) return false;
  const got = header.trim().toLowerCase();
  const secret = env("SQUAD_SECRET_KEY");
  if (timingSafeEqual((await hmacSha512Hex(secret, rawBody)).toLowerCase(), got)) return true;
  try {
    return timingSafeEqual((await hmacSha512Hex(secret, JSON.stringify(JSON.parse(rawBody)))).toLowerCase(), got);
  } catch { return false; }
}

export type Profile = {
  id: string; full_name: string; email: string | null; phone: string | null; role: string;
  verified: boolean; business_verified?: boolean; status: string; pin_hash: string | null; pin_failed: number;
  pin_locked_until: string | null; pin_changed_at?: string | null; tier: string; country: string;
  limit_overrides?: Record<string, number> | null; suspended_reason?: string | null; banned?: boolean;
};
export type AppEnv = { Variables: { uid: string; email: string | null; profile: Profile; adminRole: string } };
export const newRouter = () => new Hono<AppEnv>();

export async function parseBody<T>(c: { req: { json: () => Promise<unknown> } }, schema: ZodSchema<T>): Promise<T> {
  let raw: unknown;
  try { raw = await c.req.json(); } catch { throw new HttpError(400, "Invalid JSON body"); }
  const r = schema.safeParse(raw);
  if (!r.success) throw new HttpError(400, r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  return r.data;
}

export async function getSetting<T = any>(key: string): Promise<T> {
  const { data, error } = await admin.from("app_settings").select("value").eq("key", key).single();
  if (error || !data) throw new HttpError(500, `Missing setting ${key}`);
  return data.value as T;
}

// Rules that the admin can change. Missing values fall back to these.
export async function getRules() {
  const { data } = await admin.from("app_settings").select("value").eq("key", "rules").maybeSingle();
  return { min_fund_kobo: 10_000, min_withdraw_kobo: 100_000, min_transfer_kobo: 10_000, boost_discount_pct: 50,
    withdraw_squad_fee_kobo: 5_000, withdraw_fee_flat_kobo: 0, withdraw_fee_pct: 0,   // withdrawal charges: the person withdrawing pays them
    ...((data?.value as Record<string, number>) ?? {}) };
}
// Charges ADDED on top of what the person withdraws: the bank/Squad transfer fee plus the platform's own fee (flat + percent).
// Withdraw 5,000 and the wallet pays 5,000 + charges; the bank receives the full 5,000.
export function withdrawFees(amountKobo: number, r: Record<string, number>) {
  const squad = Math.max(0, Math.round(Number(r.withdraw_squad_fee_kobo) || 0));
  const own = Math.max(0, Math.round(Number(r.withdraw_fee_flat_kobo) || 0) + Math.round(amountKobo * (Number(r.withdraw_fee_pct) || 0) / 100));
  return { squad, own, total: squad + own };
}

// ===== Fingerprint (WebAuthn) =====
const RP_ID = () => Deno.env.get("WEBAUTHN_RP_ID") ?? "ememart.com";
const RP_ORIGINS = () => (Deno.env.get("WEBAUTHN_ORIGINS") ?? "https://www.ememart.com,https://ememart.com").split(",").map((x) => x.trim());
const b64uToBytes = (s: string) => {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "="));
  return Uint8Array.from(b, (ch) => ch.charCodeAt(0));
};
const bytesToB64u = (u: Uint8Array) => btoa(String.fromCharCode(...u)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const bytesToB64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const b64ToBytes = (s: string) => Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));
const eqBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

/** Makes a one-time challenge that lives 2 minutes. */
export async function newBioChallenge(userId: string | null, purpose: "register" | "login" | "confirm") {
  const chal = bytesToB64u(crypto.getRandomValues(new Uint8Array(32)));
  const { data, error } = await admin.from("webauthn_challenges")
    .insert({ user_id: userId, purpose, challenge: chal }).select("id").single();
  if (error || !data) throw new HttpError(500, "Could not start fingerprint check");
  // tidy old rows now and then
  if (Math.random() < 0.05) await admin.from("webauthn_challenges").delete().lt("expires_at", new Date(Date.now() - 3600_000).toISOString());
  return { challenge_id: data.id as string, challenge: chal };
}

async function takeChallenge(id: string, purpose: string, userId: string | null): Promise<string> {
  // single use: flip used=false -> true atomically
  const { data } = await admin.from("webauthn_challenges").update({ used: true })
    .eq("id", id).eq("used", false).eq("purpose", purpose).gt("expires_at", new Date().toISOString())
    .select("challenge,user_id").maybeSingle();
  if (!data) throw new HttpError(400, "Fingerprint check expired. Try again.");
  if (userId && data.user_id && data.user_id !== userId) throw new HttpError(403, "Fingerprint check does not belong to this account");
  return data.challenge as string;
}

function derToRaw(der: Uint8Array): Uint8Array {
  // ECDSA DER (30 len 02 rlen r 02 slen s) -> 64 byte r||s
  let o = 2; if (der[1] & 0x80) o = 2 + (der[1] & 0x7f);
  if (der[o] !== 0x02) throw new Error("bad sig");
  let rl = der[o + 1]; let r = der.slice(o + 2, o + 2 + rl); o = o + 2 + rl;
  if (der[o] !== 0x02) throw new Error("bad sig");
  let sl = der[o + 1]; let s = der.slice(o + 2, o + 2 + sl);
  const fix = (x: Uint8Array) => { while (x.length > 32 && x[0] === 0) x = x.slice(1); const out = new Uint8Array(32); out.set(x, 32 - x.length); return out; };
  const out = new Uint8Array(64); out.set(fix(r), 0); out.set(fix(s), 32); return out;
}

type BioAssertion = { id: string; clientDataJSON: string; authenticatorData: string; signature: string };

/** Checks the browser's fingerprint answer. Returns the credential row. Throws on anything wrong. */
export async function verifyAssertion(a: BioAssertion, expectedChallenge: string, cred: { public_key: string; alg: number; sign_count: number }) {
  const cdBytes = b64uToBytes(a.clientDataJSON);
  const cd = JSON.parse(new TextDecoder().decode(cdBytes));
  if (cd.type !== "webauthn.get") throw new HttpError(400, "Wrong fingerprint response type");
  if (cd.challenge !== expectedChallenge) throw new HttpError(400, "Fingerprint challenge mismatch");
  if (!RP_ORIGINS().includes(cd.origin)) throw new HttpError(400, "Fingerprint came from an unknown site");
  const ad = b64uToBytes(a.authenticatorData);
  if (ad.length < 37) throw new HttpError(400, "Bad authenticator data");
  const rpHash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(RP_ID())));
  if (!eqBytes(ad.slice(0, 32), rpHash)) throw new HttpError(400, "Fingerprint is for a different site");
  const flags = ad[32];
  if (!(flags & 0x01)) throw new HttpError(400, "User presence missing");
  if (!(flags & 0x04)) throw new HttpError(400, "Fingerprint was not verified on the phone");
  const counter = new DataView(ad.buffer, ad.byteOffset + 33, 4).getUint32(0, false);
  if (counter !== 0 && Number(cred.sign_count) !== 0 && counter <= Number(cred.sign_count)) throw new HttpError(401, "This fingerprint credential looks cloned");
  const cdHash = new Uint8Array(await crypto.subtle.digest("SHA-256", cdBytes));
  const signed = new Uint8Array(ad.length + 32); signed.set(ad, 0); signed.set(cdHash, ad.length);
  const spki = b64ToBytes(cred.public_key);
  const sig = b64uToBytes(a.signature);
  let ok = false;
  try {
    if (cred.alg === -7) {
      const key = await crypto.subtle.importKey("spki", spki, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
      ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, derToRaw(sig), signed);
    } else if (cred.alg === -257) {
      const key = await crypto.subtle.importKey("spki", spki, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
      ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sig, signed);
    }
  } catch { ok = false; }
  if (!ok) throw new HttpError(401, "Fingerprint not recognised");
  return counter;
}

const bioSchema = z.object({
  challenge_id: z.string().uuid(),
  id: z.string().min(1).max(1024), clientDataJSON: z.string().max(8192),
  authenticatorData: z.string().max(4096), signature: z.string().max(4096),
});

/** Confirms a payment with either the PIN or a fingerprint. Use this wherever a PIN was required. */
export async function confirmWithPinOrBio(p: Profile, b: { pin?: string; bio?: z.infer<typeof bioSchema> }) {
  if (b.bio) {
    const chal = await takeChallenge(b.bio.challenge_id, "confirm", p.id);
    const { data: cred } = await admin.from("webauthn_credentials").select("*").eq("id", b.bio.id).eq("user_id", p.id).maybeSingle();
    if (!cred) throw new HttpError(401, "Fingerprint not recognised. Use your PIN.");
    const counter = await verifyAssertion(b.bio, chal, cred);
    await admin.from("webauthn_credentials").update({ sign_count: counter, last_used_at: new Date().toISOString() }).eq("id", cred.id);
    return;
  }
  if (!b.pin) throw new HttpError(400, "Enter your PIN or use your fingerprint");
  await checkPin(p, b.pin);
}

/** Checks the transaction PIN with lockout (5 wrong tries -> 15 minutes). */
export async function checkPin(p: Profile, pin: string) {
  if (p.pin_locked_until && new Date(p.pin_locked_until) > new Date()) {
    throw new HttpError(423, "PIN locked. Try again later.");
  }
  if (!p.pin_hash) throw new HttpError(400, "Set a transaction PIN first");
  // The try is counted BEFORE it is checked, one at a time per person, so many guesses sent at once cannot beat the lockout.
  const { data: allowed, error: attErr } = await admin.rpc("pin_begin_attempt", { p_user: p.id });
  if (attErr) throw new HttpError(503, "Could not check your PIN right now. Try again.");
  if (!allowed) throw new HttpError(423, "PIN locked. Try again in 15 minutes.");
  if (await verifyPinHash(pin, p.pin_hash)) {
    await admin.from("profiles").update({ pin_failed: 0, pin_locked_until: null }).eq("id", p.id);
    return;
  }
  throw new HttpError(401, "Wrong PIN");
}

/** Sum of ledger amounts for a user in the last 24h for the given kinds. */
export async function last24hSum(uid: string, kinds: string[]): Promise<number> {
  const since = new Date(Date.now() - 24 * 3600_000).toISOString();
  const { data } = await admin.from("ledger_entries").select("amount_kobo")
    .eq("user_id", uid).in("kind", kinds).gte("created_at", since);
  return (data ?? []).reduce((s: number, r: any) => s + Number(r.amount_kobo), 0);
}

// Money a person spent today (orders, bookings, boosts, plans, VTU, transfers and tips), less refunds. Limit is set in the admin dashboard.
export async function assertDailySpend(p: { id: string; verified: boolean; limit_overrides?: Record<string, number> | null }, amountKobo: number) {
  const lim = await limitsFor(p);
  const cap = Number(lim?.daily_spend ?? 1_000_000);
  // limits the person set for themselves (Account > Spending limits). They can only make the limit stricter, never looser.
  const { data: ud } = await admin.from("user_data").select("value").eq("user_id", p.id).eq("key", "ememart_spend_limits").maybeSingle();
  const mine = (ud?.value ?? {}) as { daily?: number; weekly?: number };
  const myDaily = Math.round(Number(mine.daily) * 100), myWeekly = Math.round(Number(mine.weekly) * 100);
  const capDay = myDaily > 0 ? Math.min(cap, myDaily) : cap;
  const now = Date.now();
  const since = new Date(now - (myWeekly > 0 ? 7 * 24 : 24) * 3600_000).toISOString();
  const dayStart = now - 24 * 3600_000;
  const { data } = await admin.from("ledger_entries").select("amount_kobo, kind, meta, created_at")
    .eq("user_id", p.id).gte("created_at", since)
    .in("kind", ["escrow_hold", "escrow_refund", "boost", "tier", "vtu", "vtu_refund", "adjustment"]);
  let spent = 0, spentWeek = 0;
  for (const r of data ?? []) {
    const reason = (r.meta as { reason?: string } | null)?.reason;
    if (r.kind === "adjustment" && reason !== "transfer" && reason !== "tip") continue;
    spentWeek -= Number(r.amount_kobo);
    if (new Date(r.created_at as string).getTime() >= dayStart) spent -= Number(r.amount_kobo);
  }
  if (spent + amountKobo > capDay) {
    const left = Math.max(0, capDay - spent);
    throw new HttpError(400, `${capDay < cap ? "Your own daily spending limit" : "Daily spending limit"} reached. You can spend ${money(left)} more in the next 24 hours.`);
  }
  if (myWeekly > 0 && spentWeek + amountKobo > myWeekly) {
    throw new HttpError(400, `Your own weekly spending limit reached. You can spend ${money(Math.max(0, myWeekly - spentWeek))} more this week.`);
  }
}

// ---------- security settings, rate limits, PIN-change cooldown ----------
export async function getSecurity(): Promise<{ admin_require_mfa: boolean; pin_change_cooldown_hours: number }> {
  const { data } = await admin.from("app_settings").select("value").eq("key", "security").maybeSingle();
  return { admin_require_mfa: false, pin_change_cooldown_hours: 24, ...((data?.value as Record<string, unknown>) ?? {}) } as any;
}

/** True when this key has used up its allowance. If the database cannot answer we let the request through (never block everyone). */
export async function overLimit(key: string, limit: number, seconds: number): Promise<boolean> {
  try {
    const { data, error } = await admin.rpc("rate_hit", { p_key: key, p_limit: limit, p_window_seconds: seconds });
    return !error && data === false;
  } catch { return false; }
}

/** After a PIN is changed or reset, moving money out is paused for a while (set in admin). A thief who changes the PIN cannot cash out at once. */
export async function assertPinCooldown(p: { pin_changed_at?: string | null }) {
  if (!p.pin_changed_at) return;
  const hours = Number((await getSecurity()).pin_change_cooldown_hours) || 0;
  if (hours <= 0) return;
  const until = new Date(p.pin_changed_at).getTime() + hours * 3600_000;
  if (Date.now() < until) {
    const left = Math.ceil((until - Date.now()) / 3600_000);
    throw new HttpError(403, `For your safety, sending money out is paused for ${left} more hour${left === 1 ? "" : "s"} after a PIN change.`);
  }
}

export const pinSchema = z.string().regex(/^\d{4,6}$/, "PIN must be 4-6 digits");

export const me = newRouter();

me.get("/me", async (c) => {
  const p = c.get("profile");
  const [{ data: wallet }, { data: adm }, { data: pend }, { data: lockVa }] = await Promise.all([
    admin.from("wallets").select("balance_kobo").eq("user_id", p.id).single(),
    admin.from("admin_users").select("role").eq("user_id", p.id).maybeSingle(),
    admin.from("role_applications").select("role").eq("user_id", p.id).eq("status", "pending").maybeSingle(),
    admin.from("virtual_accounts").select("user_id").eq("user_id", p.id).maybeSingle(),
  ]);
  // older gold-tick accounts: use the business name they typed in their profile as the public business name
  if (p.business_verified && !p.business_name && String(p.business ?? "").trim().length >= 2) {
    const nm = String(p.business).trim();
    const { error: bfErr } = await admin.from("profiles").update({ business_name: nm, display_mode: "business" }).eq("id", p.id).is("business_name", null);
    if (!bfErr) { p.business_name = nm; p.display_mode = "business"; }
  }
  const { pin_hash, pin_failed, pin_locked_until, ...safe } = p;
  return c.json({ name_locked: !!lockVa, profile: safe, has_pin: !!pin_hash, balance_kobo: wallet?.balance_kobo ?? 0, admin_role: adm?.role ?? null, pending_role: pend?.role ?? null });
});

// Profile form: saved by the server so phone and business name are really stored (the browser may only change name/photo/area).
me.post("/me/profile", async (c) => {
  const p = c.get("profile");
  const b = await parseBody(c, z.object({
    full_name: z.string().trim().min(1, "Enter your name").max(80),
    business: z.string().trim().max(80).optional().default(""),
    phone: z.string().trim().max(20).optional().default(""),
    town: z.string().trim().max(60).optional().default(""),
    lga: z.string().trim().max(60).optional().default(""),
    state: z.string().trim().max(60).optional().default(""),
  }));
  let phone: string | null = null;
  if (b.phone) {
    let d = b.phone.replace(/[^\d+]/g, "");
    if (d.startsWith("+234")) d = "0" + d.slice(4);
    else if (d.startsWith("234") && d.length === 13) d = "0" + d.slice(3);
    if (!/^0\d{10}$/.test(d)) throw new HttpError(400, "Enter an 11-digit phone number, like 08012345678.");
    phone = d;
  }
  const area = [b.town, b.lga, b.state].filter(Boolean).join(", ");
  const { data: lockVa } = await admin.from("virtual_accounts").select("user_id").eq("user_id", p.id).maybeSingle();
  // business name: locked while gold. After a role change the person may rename it once; then it stays locked until verified again.
  let bizValue: string | null = b.business || null, bizLeft: number | null | undefined = undefined;
  if (p.business_verified) bizValue = p.business;
  else if (p.business_edit_left !== null && p.business_edit_left !== undefined && (b.business || null) !== (p.business ?? null)) {
    if (Number(p.business_edit_left) <= 0) { bizValue = p.business; }
    else bizLeft = Number(p.business_edit_left) - 1;
  }
  const { error } = await admin.from("profiles").update({
    ...(bizLeft !== undefined ? { business_edit_left: bizLeft } : {}),
    // a verified person keeps the verified name; a verified business keeps its business name
    full_name: (lockVa || p.verified) ? p.full_name : b.full_name, business: bizValue, phone, area: area || null,
  }).eq("id", p.id);
  if (error) {
    if ((error as { code?: string }).code === "23505") throw new HttpError(409, "That phone number is already used by another account.");
    throw new HttpError(500, "Could not save your profile. Please try again.");
  }
  await audit(p.id, "profile.update", p.id, { phone_changed: phone !== (p.phone ?? null) });
  return c.json({ ok: true });
});

me.post("/me/pin", async (c) => {
  const p = c.get("profile");
  const { pin, old_pin } = await parseBody(c, z.object({ pin: pinSchema, old_pin: pinSchema.optional() }));
  if (p.pin_hash) {
    if (!old_pin) throw new HttpError(400, "old_pin required to change PIN");
    await checkPin(p, old_pin);
  }
  await admin.from("profiles").update({ pin_hash: await hashPin(pin), pin_failed: 0, pin_locked_until: null, ...(p.pin_hash ? { pin_changed_at: new Date().toISOString() } : {}) }).eq("id", p.id);
  if (p.pin_hash) await audit(p.id, "pin_changed", p.id, {});
  return c.json({ ok: true });
});

// Forgot the PIN: prove it is you with the account password, then choose a new PIN.
// Supabase Auth rate-limits wrong passwords, and we also count them here.
me.post("/me/pin/reset", async (c) => {
  const p = c.get("profile");
  const email = p.email ?? c.get("email");
  const { password, pin } = await parseBody(c, z.object({ password: z.string().min(1).max(200), pin: pinSchema }));
  if (!email) throw new HttpError(400, "No email on this account. Contact help@ememart.com");
  const r = await fetch(`${Deno.env.get("SUPABASE_URL")}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: Deno.env.get("SUPABASE_ANON_KEY") ?? "" },
    body: JSON.stringify({ email, password }),
  });
  if (!r.ok) throw new HttpError(401, "That password is not correct. If you signed up with Google, email help@ememart.com to reset your PIN.");
  await admin.from("profiles").update({ pin_hash: await hashPin(pin), pin_failed: 0, pin_locked_until: null, pin_changed_at: new Date().toISOString() }).eq("id", p.id);
  await audit(p.id, "pin_reset", p.id, {});
  return c.json({ ok: true });
});


// ----- fingerprint -----
me.get("/me/bio", async (c) => {
  const p = c.get("profile");
  const { data } = await admin.from("webauthn_credentials").select("id,device_label,created_at,last_used_at").eq("user_id", p.id).order("created_at");
  return c.json({ credentials: data ?? [] });
});

// Step 1 of turning fingerprint on: prove it is you with the PIN, get a challenge.
me.post("/me/bio/register-options", async (c) => {
  const p = c.get("profile");
  const { pin } = await parseBody(c, z.object({ pin: pinSchema }));
  await checkPin(p, pin);
  const { count } = await admin.from("webauthn_credentials").select("id", { count: "exact", head: true }).eq("user_id", p.id);
  if ((count ?? 0) >= 5) throw new HttpError(400, "You already have 5 fingerprints on this account. Remove one first.");
  const ch = await newBioChallenge(p.id, "register");
  return c.json({ ...ch, rp_id: RP_ID(), user_id: bytesToB64u(new TextEncoder().encode(p.id)), user_name: p.email ?? c.get("email") ?? p.id, display_name: p.full_name ?? "Ememart user" });
});

// Step 2: the phone made a key pair behind the fingerprint; we keep the public half.
me.post("/me/bio/register", async (c) => {
  const p = c.get("profile");
  const b = await parseBody(c, z.object({
    challenge_id: z.string().uuid(), id: z.string().min(1).max(1024), clientDataJSON: z.string().max(8192),
    authenticatorData: z.string().max(4096), public_key: z.string().min(40).max(2048), alg: z.number().int(),
    device_label: z.string().max(60).optional(),
  }));
  if (b.alg !== -7 && b.alg !== -257) throw new HttpError(400, "This phone uses a fingerprint type we do not support yet");
  const chal = await takeChallenge(b.challenge_id, "register", p.id);
  const cd = JSON.parse(new TextDecoder().decode(b64uToBytes(b.clientDataJSON)));
  if (cd.type !== "webauthn.create" || cd.challenge !== chal) throw new HttpError(400, "Fingerprint setup did not match");
  if (!RP_ORIGINS().includes(cd.origin)) throw new HttpError(400, "Fingerprint came from an unknown site");
  const ad = b64uToBytes(b.authenticatorData);
  const rpHash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(RP_ID())));
  if (ad.length < 37 || !eqBytes(ad.slice(0, 32), rpHash)) throw new HttpError(400, "Fingerprint is for a different site");
  if (!(ad[32] & 0x04)) throw new HttpError(400, "Fingerprint was not verified on the phone");
  const spki = b64ToBytes(b.public_key.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(b.public_key.length / 4) * 4, "="));
  try {
    if (b.alg === -7) await crypto.subtle.importKey("spki", spki, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    else await crypto.subtle.importKey("spki", spki, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  } catch { throw new HttpError(400, "Could not read the fingerprint key"); }
  const { error } = await admin.from("webauthn_credentials").insert({
    id: b.id, user_id: p.id, public_key: bytesToB64(spki), alg: b.alg, device_label: b.device_label ?? null,
  });
  if (error) throw new HttpError(409, "This fingerprint is already registered");
  await audit(p.id, "bio_enabled", p.id, { label: b.device_label ?? null });
  return c.json({ ok: true });
});

me.post("/me/bio/remove", async (c) => {
  const p = c.get("profile");
  const b = await parseBody(c, z.object({ pin: pinSchema, id: z.string().min(1).max(1024).optional() }));
  await checkPin(p, b.pin);
  let q = admin.from("webauthn_credentials").delete().eq("user_id", p.id);
  if (b.id) q = q.eq("id", b.id);
  await q;
  await audit(p.id, "bio_removed", p.id, {});
  return c.json({ ok: true });
});

// Challenge for confirming a payment with the fingerprint.
me.post("/wallet/bio/challenge", async (c) => {
  const p = c.get("profile");
  const { data } = await admin.from("webauthn_credentials").select("id").eq("user_id", p.id);
  if (!data?.length) throw new HttpError(400, "Fingerprint is not turned on");
  const ch = await newBioChallenge(p.id, "confirm");
  return c.json({ ...ch, rp_id: RP_ID(), credential_ids: data.map((r) => r.id) });
});

// ----- fingerprint sign-in (no login needed yet) -----
me.post("/auth/bio/options", async () => {
  const ch = await newBioChallenge(null, "login");
  return Response.json({ ...ch, rp_id: RP_ID() }, { headers: corsHeaders });
});

me.post("/auth/bio/login", async (c) => {
  const b = await parseBody(c, bioSchema);
  const chal = await takeChallenge(b.challenge_id, "login", null);
  const { data: cred } = await admin.from("webauthn_credentials").select("*").eq("id", b.id).maybeSingle();
  if (!cred) throw new HttpError(401, "Fingerprint not recognised. Sign in with your password.");
  const counter = await verifyAssertion(b, chal, cred);
  const { data: prof } = await admin.from("profiles").select("status").eq("id", cred.user_id).maybeSingle();
  if (!prof || prof.status !== "active") throw new HttpError(403, "Account suspended");
  const { data: u } = await admin.auth.admin.getUserById(cred.user_id);
  const email = u?.user?.email;
  if (!email) throw new HttpError(400, "No email on this account. Sign in with your password.");
  const { data: link, error } = await admin.auth.admin.generateLink({ type: "magiclink", email });
  if (error || !link?.properties?.hashed_token) throw new HttpError(500, "Could not sign you in. Use your password.");
  await admin.from("webauthn_credentials").update({ sign_count: counter, last_used_at: new Date().toISOString() }).eq("id", cred.id);
  await audit(cred.user_id, "bio_login", cred.user_id, {});
  return c.json({ token_hash: link.properties.hashed_token, email });
});

// ----- delete my account -----
// Blocks while money or orders are still open, then wipes personal data and closes the login.
me.post("/me/delete", async (c) => {
  const p = c.get("profile");
  const b = await parseBody(c, z.object({ confirm: z.literal("DELETE"), pin: pinSchema.optional() }));
  if (p.pin_hash) {
    if (!b.pin) throw new HttpError(400, "Enter your transaction PIN to delete your account");
    await checkPin(p, b.pin);
  }
  const { data: adm } = await admin.from("admin_users").select("user_id").eq("user_id", p.id).maybeSingle();
  if (adm) throw new HttpError(409, "Admin accounts must be removed from the admin team first");

  const { data: w } = await admin.from("wallets").select("balance_kobo").eq("user_id", p.id).maybeSingle();
  if (Number(w?.balance_kobo ?? 0) > 0) throw new HttpError(409, "Withdraw your wallet balance before deleting your account");

  const { count: openOrders } = await admin.from("orders").select("id", { count: "exact", head: true })
    .or(`buyer_id.eq.${p.id},seller_id.eq.${p.id}`).in("status", ["held", "delivered", "disputed"]);
  if (openOrders) throw new HttpError(409, "You still have orders in progress. Finish or cancel them first");

  const { count: openBookings } = await admin.from("bookings").select("id", { count: "exact", head: true })
    .or(`buyer_id.eq.${p.id},vendor_id.eq.${p.id}`).in("status", ["requested", "accepted"]);
  if (openBookings) throw new HttpError(409, "You still have open bookings. Finish or cancel them first");

  const { count: openWd } = await admin.from("withdrawals").select("id", { count: "exact", head: true })
    .eq("user_id", p.id).eq("status", "pending");
  if (openWd) throw new HttpError(409, "A withdrawal is still processing. Try again once it completes");

  // files first (photos, avatar, ID documents), then the database rows, then the login
  for (const bucket of ["post-images", "avatars", "kyc-docs"]) {
    const { data: files } = await admin.storage.from(bucket).list(p.id, { limit: 1000 });
    const paths = (files ?? []).map((f) => `${p.id}/${f.name}`);
    if (paths.length) await admin.storage.from(bucket).remove(paths);
  }
  const { error } = await admin.rpc("delete_account_data", { p_uid: p.id });
  if (error) throw new HttpError(500, "Could not delete the account: " + error.message);
  const { error: authErr } = await admin.auth.admin.updateUserById(p.id, {
    email: `deleted-${p.id}@deleted.invalid`, ban_duration: "876000h", user_metadata: {},
  });
  if (authErr) throw new HttpError(500, "Account data was removed but the login could not be closed: " + authErr.message);
  await audit(p.id, "account.deleted", p.id, {});
  return c.json({ ok: true });
});

// Switch account type. The first switch is instant; every later switch needs admin approval.
me.post("/me/role", async (c) => {
  const p = c.get("profile");
  const b = await parseBody(c, z.object({ role: z.enum(["buyer", "vendor", "artisan", "rider"]), details: z.record(z.unknown()).default({}) }));
  if (p.role === b.role) throw new HttpError(409, "You are already on this account type");
  const { data: adm } = await admin.from("admin_users").select("user_id").eq("user_id", p.id).maybeSingle();
  if (adm) throw new HttpError(409, "Admin accounts cannot switch type");
  if ((p.role_changes ?? 0) === 0) {
    const { error: upErr } = await admin.from("profiles").update({ role: b.role, role_changes: 1, ...(p.business_verified ? { business_verified: false, business_verified_at: null, business_name: null, business_edit_left: 1 } : {}) }).eq("id", p.id);
    if (upErr) throw new HttpError(400, "Could not change your account type: " + upErr.message);
    const { data: chk } = await admin.from("profiles").select("role").eq("id", p.id).maybeSingle();
    if (!chk || chk.role !== b.role) throw new HttpError(500, "Your account type did not save. Please try again or contact support.");
    return c.json({ approved: true, role: b.role });
  }
  const { data: open } = await admin.from("role_applications").select("id").eq("user_id", p.id).eq("status", "pending").maybeSingle();
  if (open) throw new HttpError(409, "You already have a request waiting for approval");
  const { error } = await admin.from("role_applications").insert({ user_id: p.id, role: b.role, details: b.details });
  if (error) throw new HttpError(400, error.message);
  return c.json({ pending: true, role: b.role }, 201);
});

// Verified businesses choose which name the public sees
me.post("/me/display-mode", async (c) => {
  const p = c.get("profile");
  const b = await parseBody(c, z.object({ mode: z.enum(["business", "personal"]) }));
  if (!p.business_verified || !p.business_name) throw new HttpError(400, "Only a verified business can choose a public name");
  await admin.from("profiles").update({ display_mode: b.mode }).eq("id", p.id);
  return c.json({ ok: true, mode: b.mode });
});

// Verification (CAC / NIN / license). Admin reviews manually.
me.post("/verification", async (c) => {
  const p = c.get("profile");
  const b = await parseBody(c, z.object({
    kind: z.enum(["nin", "voters_card", "drivers_license", "passport", "cac", "license"]),   // cac = business; the rest = identity
    document_number: z.string().min(5).max(40),
    document_path: z.string().min(5),   // photo of the ID, in the private kyc-docs bucket: "<uid>/file.jpg"
    selfie_path: z.string().optional(),
    extra_document_path: z.string().optional(),   // CAC Status Report or MEMART
    business_name: z.string().trim().min(2).max(80).optional(),   // registered business name, as written on the CAC document
  }));
  if (b.kind === "cac" && !b.business_name) throw new HttpError(400, "Type your registered business name exactly as it is on your CAC document");
  if (b.kind === "cac" && !b.extra_document_path) throw new HttpError(400, "Upload your CAC Status Report or MEMART as well");
  for (const path of [b.document_path, b.selfie_path, b.extra_document_path]) {
    if (path && !path.startsWith(p.id + "/")) throw new HttpError(400, "File must be in your own folder");
  }
  if (b.kind === "nin" && !/^\d{11}$/.test(b.document_number)) throw new HttpError(400, "NIN must be 11 digits");
  const isBusiness = b.kind === "cac";
  {
    const { data: va } = await admin.from("virtual_accounts").select("account_name").eq("user_id", p.id).maybeSingle();
    if (!va) throw new HttpError(400, "Get your dedicated account number first (Fund wallet). Your name is confirmed by the bank there, and we match it with your ID.");
  }
  if (isBusiness && !["vendor", "rider", "artisan"].includes(String(p.role))) throw new HttpError(400, "The gold tick is for kitchens, riders and artisans");
  if (isBusiness && !p.verified) throw new HttpError(400, "Verify your identity first (NIN, voter's card, driver's licence or passport), then you can verify your business");
  if (isBusiness && p.business_verified) throw new HttpError(409, "Your business is already verified");
  if (!isBusiness && p.verified) throw new HttpError(409, "Your identity is already verified");
  {
    const folder = p.id, file = b.document_path.slice(folder.length + 1);
    const { data: found } = await admin.storage.from("kyc-docs").list(folder, { search: file, limit: 1 });
    if (!found?.length) throw new HttpError(400, "The ID photo did not upload. Please try again.");
  }
  if (isBusiness) {
    const { data: taken } = await admin.from("profiles").select("id").ilike("business_name", b.business_name!.replace(/[%_]/g, "")).neq("id", p.id).limit(1);
    if (taken?.length) throw new HttpError(409, "Another business already uses this name. If it is yours, contact support.");
  }
  // identity and business are separate: one of each can be waiting at the same time
  const { data: waiting } = await admin.from("verification_requests").select("id, kind")
    .eq("user_id", p.id).eq("status", "pending");
  if ((waiting ?? []).some((w: any) => (w.kind === "cac") === isBusiness)) throw new HttpError(409, isBusiness ? "A business verification is already pending" : "An identity verification is already pending");
  const { data, error } = await admin.from("verification_requests").insert({
    user_id: p.id, kind: b.kind, document_number_encrypted: await encrypt(b.document_number),
    document_path: b.document_path, selfie_path: b.selfie_path, extra_document_path: b.extra_document_path,
    business_name: isBusiness ? b.business_name : null,
  }).select("id").single();
  if (error) throw new HttpError(400, error.message);
  await audit(p.id, "verification.submitted", data.id, { kind: b.kind });
  return c.json({ id: data.id }, 201);
});

me.get("/verification", async (c) => {
  const { data } = await admin.from("verification_requests")
    .select("id, kind, status, reject_reason, created_at, reviewed_at")
    .eq("user_id", c.get("uid")).order("created_at", { ascending: false });
  return c.json({ requests: data ?? [] });
});

// Mark all notifications read
me.post("/notifications/read-all", async (c) => {
  await admin.from("notifications").update({ read_at: new Date().toISOString() })
    .eq("user_id", c.get("uid")).is("read_at", null);
  return c.json({ ok: true });
});

// Clear all: removes this person's notifications for real (they do not come back on another phone)
me.post("/notifications/clear", async (c) => {
  await admin.from("notifications").delete().eq("user_id", c.get("uid"));
  return c.json({ ok: true });
});

// Nigerian bank list for withdrawals. Squad has no "list banks" endpoint; this is the table of
// 6-digit NIP bank codes from Squad's Transfer API documentation (docs.squadco.com/Transfer-API/transfer-apis).
// If Squad adds banks, add a line here and redeploy. Popular banks are listed first.
export const BANKS: { code: string; name: string }[] = [
  { code: "000013", name: "GTBank Plc" },
  { code: "000014", name: "Access Bank" },
  { code: "000015", name: "Zenith Bank Plc" },
  { code: "000004", name: "United Bank for Africa" },
  { code: "000016", name: "First Bank of Nigeria" },
  { code: "100004", name: "Opay Digital Services LTD" },
  { code: "100033", name: "PalmPay Limited" },
  { code: "090267", name: "Kuda Microfinance Bank" },
  { code: "090405", name: "Moniepoint Microfinance Bank" },
  { code: "000012", name: "StanbicIBTC Bank" },
  { code: "000003", name: "FCMB" },
  { code: "000007", name: "Fidelity Bank" },
  { code: "000017", name: "Wema Bank" },
  { code: "000001", name: "Sterling Bank" },
  { code: "000008", name: "Polaris Bank" },
  { code: "000018", name: "Union Bank" },
  { code: "000023", name: "Providus Bank" },
  { code: "000010", name: "Ecobank Bank" },
  { code: "000011", name: "Unity Bank" },
  { code: "000006", name: "JAIZ Bank" },
  { code: "090551", name: "FairMoney Microfinance Bank" },
  { code: "090110", name: "VFD MFB" },
  { code: "110005", name: "3line Card Management Limited" },
  { code: "120001", name: "9Payment Service Bank" },
  { code: "050005", name: "AAA Finance" },
  { code: "090270", name: "AB Microfinance Bank" },
  { code: "070010", name: "Abbey Mortgage Bank" },
  { code: "090260", name: "Above Only Microfinance Bank" },
  { code: "090197", name: "ABU Microfinance Bank" },
  { code: "090545", name: "Abulesoro Microfinance Bank" },
  { code: "090202", name: "Accelerex Network Limited" },
  { code: "100052", name: "Access Yello" },
  { code: "100013", name: "AccessMobile" },
  { code: "090134", name: "Accion Microfinance Bank" },
  { code: "090483", name: "Ada Microfinance Bank" },
  { code: "090160", name: "Addosser Microfinance Bank" },
  { code: "090268", name: "Adeyemi College Staff Microfinance Bank" },
  { code: "090155", name: "Advans La Fayette Microfinance Bank" },
  { code: "090292", name: "Afekhafe Microfinance Bank" },
  { code: "090518", name: "Afemai Microfinance Bank" },
  { code: "100028", name: "AG Mortgage Bank" },
  { code: "090608", name: "Akpo Microfinance Bank" },
  { code: "090531", name: "Aku Microfinance Bank" },
  { code: "090561", name: "Akuchuckwu Microfinance Bank" },
  { code: "070025", name: "Akwa Savings & Loans Limited" },
  { code: "090133", name: "AL-Barakah Microfinance Bank" },
  { code: "090277", name: "Al-Hayat Microfinance Bank" },
  { code: "090259", name: "Alekun Microfinance Bank" },
  { code: "090297", name: "Alert Microfinance Bank" },
  { code: "090131", name: "Allworkers Microfinance Bank" },
  { code: "090548", name: "Ally Microfinance Bank" },
  { code: "090169", name: "Alpha Kapital Microfinance Bank" },
  { code: "090489", name: "Alvana Microfinance Bank" },
  { code: "090394", name: "Amac Microfinance Bank" },
  { code: "090180", name: "Amju Unique Microfinance Bank" },
  { code: "090116", name: "AMML MFB" },
  { code: "090610", name: "Amoye Microfinance Bank" },
  { code: "090529", name: "Ampersand Microfinance Bank" },
  { code: "090476", name: "Anchorage Microfinance Bank" },
  { code: "090469", name: "Aniocha Microfinance bank" },
  { code: "090143", name: "Apeks Microfinance Bank" },
  { code: "090376", name: "Apple Microfinance Bank" },
  { code: "090307", name: "Aramoko Microfinance Bank" },
  { code: "090282", name: "Arise Microfinance Bank" },
  { code: "090001", name: "ASOSavings & Loans" },
  { code: "090544", name: "Aspire Microfinance Bank" },
  { code: "090287", name: "AssetMatrix Microfinance Bank" },
  { code: "090473", name: "Assets Microfinance Bank" },
  { code: "090172", name: "Astrapolaris Microfinance Bank" },
  { code: "090264", name: "Auchi Microfinance Bank" },
  { code: "090600", name: "Ave Maria Microfinance Bank" },
  { code: "090540", name: "Aztec Microfinance Bank" },
  { code: "090188", name: "Baines Credit Microfinance Bank" },
  { code: "090563", name: "Balera Microfinance Bank" },
  { code: "090181", name: "Balogun Fulani Microfinance Bank" },
  { code: "090326", name: "Balogun Gambari Microfinance Bank" },
  { code: "090581", name: "Banc Corp MFB" },
  { code: "090127", name: "BC Kash Microfinance Bank" },
  { code: "090615", name: "Beststar MFB" },
  { code: "090336", name: "BIPC Microfinance Bank" },
  { code: "090555", name: "BishopGate Microfinance Bank" },
  { code: "090538", name: "BluePrint Investments Microfinance Bank" },
  { code: "090117", name: "Boctrust Microfinance Bank" },
  { code: "090444", name: "BOI Microfinance Bank" },
  { code: "090494", name: "Boji MFB" },
  { code: "090395", name: "Borgu Microfinance Bank" },
  { code: "090176", name: "Bosak Microfinance Bank" },
  { code: "090148", name: "Bowen Microfinance Bank" },
  { code: "050006", name: "Branch International Financial Services" },
  { code: "070015", name: "Brent Mortgage Bank" },
  { code: "090293", name: "Brethren Microfinance Bank" },
  { code: "090393", name: "Bridgeway Microfinance Bank" },
  { code: "090308", name: "Brightway Microfinance Bank" },
  { code: "090568", name: "Broadview Microfinance Bank" },
  { code: "090406", name: "Business Support Microfinance Bank" },
  { code: "090472", name: "Caretaker Microfinance Bank" },
  { code: "090634", name: "Cashbridge Microfinance Bank" },
  { code: "090360", name: "CashConnect Microfinance Bank" },
  { code: "090562", name: "Cedar Microfinance Bank" },
  { code: "100005", name: "Cellulant" },
  { code: "090154", name: "CEMCS Microfinance Bank" },
  { code: "090470", name: "Changan RTS Microfinance Bank" },
  { code: "090523", name: "Chase Microfinance Bank" },
  { code: "090141", name: "Chikum Microfinance Bank" },
  { code: "090490", name: "Chukwunenye MFB" },
  { code: "090480", name: "Cintrust Microfinance Bank" },
  { code: "090144", name: "CIT Microfinance Bank" },
  { code: "000009", name: "Citi Bank" },
  { code: "090254", name: "Coalcamp Microfinance Bank" },
  { code: "090374", name: "Coastline Microfinance Bank" },
  { code: "090530", name: "Confidence MFB" },
  { code: "090380", name: "Conpro Microfinance Bank" },
  { code: "090553", name: "Consistent Trust Microfinance Bank" },
  { code: "090130", name: "Consumer Microfinance Bank" },
  { code: "100032", name: "Contec Global Infotech Limited (NowNow)" },
  { code: "070021", name: "Coop Mortgage Bank" },
  { code: "090365", name: "Corestep Microfinance Bank" },
  { code: "060001", name: "Coronation Merchant Bank" },
  { code: "070006", name: "Covenant MFB" },
  { code: "090159", name: "Credit Afrique Microfinance Bank" },
  { code: "090611", name: "Creditville MFB" },
  { code: "090526", name: "Crescent Microfinance Bank" },
  { code: "110017", name: "Crowdforce" },
  { code: "110014", name: "Cyberspace Limited" },
  { code: "090391", name: "Davodani Microfinance Bank" },
  { code: "090167", name: "Daylight Microfinance Bank" },
  { code: "070023", name: "Delta Trust Microfinance Bank" },
  { code: "000005", name: "Diamond Bank" },
  { code: "050013", name: "Dignity Finance" },
  { code: "090156", name: "e-Barcs Microfinance Bank" },
  { code: "090294", name: "Eagle Flight Microfinance Bank" },
  { code: "100021", name: "Eartholeum" },
  { code: "100008", name: "Ecobank Xpress Account" },
  { code: "100030", name: "EcoMobile" },
  { code: "090310", name: "EdFin Microfinance Bank" },
  { code: "090556", name: "Egwafin Microfinance Bank" },
  { code: "090389", name: "EK-Reliable Microfinance Bank" },
  { code: "090097", name: "Ekondo MFB" },
  { code: "090273", name: "Emeralds Microfinance Bank" },
  { code: "090114", name: "Empire trust MFB" },
  { code: "050012", name: "Enco Finance" },
  { code: "090539", name: "Enrich Microfinance Bank" },
  { code: "000019", name: "Enterprise Bank" },
  { code: "090189", name: "Esan Microfinance Bank" },
  { code: "090166", name: "Eso-E Microfinance Bank" },
  { code: "090982", name: "Ethica MFB" },
  { code: "100006", name: "eTranzact" },
  { code: "090304", name: "Evangel Microfinance Bank" },
  { code: "090332", name: "Evergreen Microfinance Bank" },
  { code: "090572", name: "EWT Microfinance Bank" },
  { code: "090541", name: "Excellent Microfinance Bank" },
  { code: "090328", name: "Eyowo" },
  { code: "050009", name: "Fast Credit" },
  { code: "090179", name: "FAST Microfinance Bank" },
  { code: "090107", name: "FBN Mortgages Limited" },
  { code: "100014", name: "FBNMobile" },
  { code: "060002", name: "FBNQUEST Merchant Bank" },
  { code: "090409", name: "FCMB BETA" },
  { code: "100031", name: "FCMB Easy Account" },
  { code: "090290", name: "FCT Microfinance Bank" },
  { code: "090398", name: "Federal Polytechnic Nekede Microfinance Bank" },
  { code: "090318", name: "Federal University Dutse Microfinance Bank" },
  { code: "090482", name: "Fedeth Microfinance Bank" },
  { code: "090298", name: "FedPoly Nasarawa Microfinance Bank" },
  { code: "100001", name: "FET" },
  { code: "050002", name: "FEWCHORE FINANCE COMPANY LIMITED" },
  { code: "090153", name: "FFS Microfinance Bank" },
  { code: "070026", name: "FHA Mortgage Bank" },
  { code: "100019", name: "Fidelity Mobile" },
  { code: "090126", name: "Fidfund Microfinance Bank" },
  { code: "090507", name: "FIMS MFB" },
  { code: "090111", name: "FinaTrust Microfinance Bank" },
  { code: "090366", name: "Firmus Microfinance Bank" },
  { code: "110004", name: "First Apple Limited" },
  { code: "070014", name: "First Generation Mortgage Bank" },
  { code: "090575", name: "First Midas Microfinance Bank" },
  { code: "090285", name: "First Option Microfinance Bank" },
  { code: "090164", name: "First Royal Microfinance Bank" },
  { code: "090614", name: "Flourish MFB" },
  { code: "110002", name: "Flutterwave Technology Solutions Limited" },
  { code: "070002", name: "Fortis Microfinance Bank" },
  { code: "100016", name: "FortisMobile" },
  { code: "400001", name: "FSDH Merchant Bank" },
  { code: "090145", name: "Fullrange Microfinance Bank" },
  { code: "050010", name: "Fundquest Financial Services Limited" },
  { code: "090158", name: "Futo Microfinance Bank" },
  { code: "090591", name: "Gabsyn Microfinance Bank Limited" },
  { code: "090168", name: "Gashua Microfinance Bank" },
  { code: "070009", name: "Gateway Mortgage Bank" },
  { code: "090579", name: "Gbede Microfinance Bank" },
  { code: "090475", name: "Giant Stride Microfinance Bank" },
  { code: "090411", name: "Giginya Microfinance bank" },
  { code: "090186", name: "Girei Microfinance Bank" },
  { code: "000027", name: "Globus Bank" },
  { code: "090278", name: "Glory Microfinance Bank" },
  { code: "090408", name: "GMB Microfinance Bank" },
  { code: "090574", name: "GOLDMAN MFB" },
  { code: "100022", name: "GoMoney" },
  { code: "090467", name: "Good Neighbours Microfinance Bank" },
  { code: "090495", name: "Goodnews Microfinance Bank" },
  { code: "090122", name: "Gowans Microfinance Bank" },
  { code: "090550", name: "Green Energy Microfinance Bank" },
  { code: "090178", name: "GreenBank Microfinance Bank" },
  { code: "090269", name: "Greenville Microfinance Bank" },
  { code: "060004", name: "Greenwich Merchant Bank" },
  { code: "090195", name: "Grooming Microfinance Bank" },
  { code: "090385", name: "GTI Microfinance Bank" },
  { code: "100009", name: "GTMobile" },
  { code: "090147", name: "Hackman Microfinance Bank" },
  { code: "070017", name: "Haggai Mortgage Bank Limited" },
  { code: "090291", name: "Halal Credit Microfinance Bank" },
  { code: "090121", name: "Hasal Microfinance Bank" },
  { code: "090363", name: "Headway Microfinance Bank" },
  { code: "100017", name: "Hedonmark" },
  { code: "000020", name: "Heritage" },
  { code: "090175", name: "HighStreet Microfinance Bank" },
  { code: "070024", name: "Homebase Mortgage Bank" },
  { code: "120002", name: "HopePSB" },
  { code: "090598", name: "IBA Microfinance Bank" },
  { code: "090118", name: "IBILE Microfinance Bank" },
  { code: "090532", name: "IBOLO Microfinance Bank" },
  { code: "090519", name: "Iboma Fadama Microfinance Bank" },
  { code: "090488", name: "Ibu-Aje Microfinance Bank" },
  { code: "090546", name: "Ijebu-Ife Microfinance Bank" },
  { code: "090324", name: "Ikenne Microfinance Bank" },
  { code: "090279", name: "Ikire Microfinance Bank" },
  { code: "090536", name: "Ikoyi-Osun Microfinance Bank" },
  { code: "090571", name: "Ilaro Poly Microfinance Bank" },
  { code: "090370", name: "Ilisan Microfinance Bank" },
  { code: "090258", name: "Imo State Microfinance Bank" },
  { code: "100024", name: "Imperial Homes Mortgage Bank" },
  { code: "090157", name: "Infinity Microfinance Bank" },
  { code: "070016", name: "Infinity Trust Mortgage Bank" },
  { code: "100029", name: "Innovectives Kesh" },
  { code: "100027", name: "Intellifin" },
  { code: "090386", name: "Interland Microfinance Bank" },
  { code: "110003", name: "Interswitch Limited" },
  { code: "090149", name: "IRL Microfinance Bank" },
  { code: "090377", name: "Isaleoyo Microfinance Bank" },
  { code: "090584", name: "Island Microfinance Bank" },
  { code: "090578", name: "Iwade MFB Ltd" },
  { code: "090543", name: "Iwoama Microfinance Bank" },
  { code: "090570", name: "Iyamoye Microfinance Bank" },
  { code: "090337", name: "Iyeru Okin Microfinance Bank" },
  { code: "090620", name: "Iyin Ekiti MFB" },
  { code: "090352", name: "Jessefield Microfinance Bank" },
  { code: "090003", name: "Jubilee-Life Mortgage Bank" },
  { code: "090320", name: "KadPoly Microfinance Bank" },
  { code: "090554", name: "Kayvee Microfinance Bank" },
  { code: "090549", name: "KC Microfinance Bank" },
  { code: "090191", name: "KCMB Microfinance Bank" },
  { code: "100036", name: "Kegow (Chamsmobile)" },
  { code: "090602", name: "Kenechukwu Microfinance Bank" },
  { code: "000002", name: "Keystone Bank" },
  { code: "090299", name: "Kontagora Microfinance Bank" },
  { code: "070012", name: "Lagos Building Investment Company" },
  { code: "090177", name: "Lapo Microfinance Bank" },
  { code: "090271", name: "Lavender Microfinance Bank" },
  { code: "090372", name: "Legend Microfinance Bank" },
  { code: "090557", name: "Lifegate Microfinance Bank" },
  { code: "090477", name: "Light MFB" },
  { code: "090537", name: "Lobrem Microfinance Bank" },
  { code: "000029", name: "Lotus Bank" },
  { code: "090265", name: "Lovonus Microfinance Bank" },
  { code: "100035", name: "M36" },
  { code: "090623", name: "MAB Allianz MFB" },
  { code: "090603", name: "Macrod MFB" },
  { code: "090323", name: "Mainland Microfinance Bank" },
  { code: "090171", name: "Mainstreet Microfinance Bank" },
  { code: "090465", name: "Maintrust Microfinance Bank" },
  { code: "090174", name: "Malachy Microfinance Bank" },
  { code: "090410", name: "Maritime Microfinance Bank" },
  { code: "090321", name: "MayFair Microfinance Bank" },
  { code: "070019", name: "MayFresh Mortgage Bank" },
  { code: "090612", name: "Medef Microfinance Bank" },
  { code: "090280", name: "Megapraise Microfinance Bank" },
  { code: "090589", name: "Mercury MFB" },
  { code: "090528", name: "Mgbidi Microfinance Bank" },
  { code: "090587", name: "Microbiz MFB" },
  { code: "090136", name: "Microcred Microfinance Bank" },
  { code: "090192", name: "Midland Microfinance Bank" },
  { code: "090281", name: "MintFinex Microfinance Bank" },
  { code: "090455", name: "Mkobo Microfinance Bank" },
  { code: "100011", name: "Mkudi" },
  { code: "090362", name: "Molusi Microfinance Bank" },
  { code: "120003", name: "MoMo PSB" },
  { code: "090129", name: "Money Trust Microfinance Bank" },
  { code: "100020", name: "MoneyBox" },
  { code: "090448", name: "Moyofade Microfinance Bank" },
  { code: "090190", name: "Mutual Benefits Microfinance Bank" },
  { code: "090151", name: "Mutual Trust Microfinance Bank" },
  { code: "090152", name: "Nagarta Microfinance Bank" },
  { code: "090349", name: "Nassarawa Microfinance Bank" },
  { code: "090263", name: "Navy Microfinance Bank" },
  { code: "090128", name: "Ndiorah Microfinance Bank" },
  { code: "090329", name: "Neptune Microfinance Bank" },
  { code: "090205", name: "New Dawn Microfinance Bank" },
  { code: "090378", name: "New Golden Pastures Microfinance Bank" },
  { code: "090108", name: "New Prudential Bank" },
  { code: "090505", name: "Nigerian Prisons Microfinance Bank" },
  { code: "999999", name: "NIP Virtual Bank" },
  { code: "090194", name: "NIRSAL Microfinance Bank" },
  { code: "090535", name: "Nkpolu-Ust MFB" },
  { code: "090283", name: "Nnew Women Microfinance Bank" },
  { code: "090645", name: "Nombank MFB" },
  { code: "060003", name: "Nova Merchant Bank" },
  { code: "070001", name: "NPF MicroFinance Bank" },
  { code: "090491", name: "Nsuk MFB" },
  { code: "090516", name: "Numo Microfinance Bank" },
  { code: "090364", name: "Nuture Microfinance Bank" },
  { code: "090399", name: "Nwannegadi Microfinance Bank" },
  { code: "090345", name: "OAU Microfinance Bank" },
  { code: "090333", name: "Oche Microfinance Bank" },
  { code: "090576", name: "Octopus Microfinance Bank" },
  { code: "090119", name: "Ohafia Microfinance Bank" },
  { code: "090527", name: "Ojokoro Microfinance Bank" },
  { code: "090565", name: "Oke-Aro Oredegbe Microfinance Bank" },
  { code: "090161", name: "Okpoga Microfinance Bank" },
  { code: "090566", name: "Okuku Microfinance Bank" },
  { code: "090272", name: "Olabisi Onabanjo University Microfinance Bank" },
  { code: "090468", name: "OLOFIN OWENA Microfinance Bank" },
  { code: "090404", name: "Olowolagba Microfinance Bank" },
  { code: "090471", name: "Oluchukwu Microfinance Bank" },
  { code: "090295", name: "Omiye Microfinance Bank" },
  { code: "070007", name: "Omoluabi savings and loans" },
  { code: "100026", name: "One Finance" },
  { code: "000036", name: "Optimus Bank" },
  { code: "090492", name: "Oraukwu MFB" },
  { code: "090588", name: "Orisun MFB" },
  { code: "090567", name: "Orokam Microfinance Bank" },
  { code: "090396", name: "Oscotech Microfinance Bank" },
  { code: "090580", name: "Otech Microfinance Bank" },
  { code: "090542", name: "Otuo Microfinance Bank" },
  { code: "100002", name: "Paga" },
  { code: "070008", name: "Page Financials" },
  { code: "100003", name: "Parkway-ReadyCash" },
  { code: "090004", name: "Parralex Microfinance bank" },
  { code: "090317", name: "PatrickGold Microfinance Bank" },
  { code: "110001", name: "PayAttitude Online" },
  { code: "110006", name: "Paystack Payment Limited" },
  { code: "090137", name: "PecanTrust Microfinance Bank" },
  { code: "090196", name: "Pennywise Microfinance Bank" },
  { code: "090135", name: "Personal Trust Microfinance Bank" },
  { code: "090165", name: "Petra Microfinance Bank" },
  { code: "090289", name: "Pillar Microfinance Bank" },
  { code: "070013", name: "Platinum Mortgage Bank" },
  { code: "090534", name: "Polybadan Microfinance Bank" },
  { code: "090296", name: "Polyunwana Microfinance Bank" },
  { code: "090412", name: "Preeminent Microfinance Bank" },
  { code: "000031", name: "Premium Trust Bank" },
  { code: "090274", name: "Prestige Microfinance Bank" },
  { code: "090499", name: "Pristine Divitis Microfinance Bank" },
  { code: "090503", name: "Projects Microfinance Bank" },
  { code: "110032", name: "Prophius" },
  { code: "090303", name: "Purplemoney Microfinance Bank" },
  { code: "090569", name: "Qube Microfinance Bank" },
  { code: "090261", name: "Quickfund Microfinance Bank" },
  { code: "000024", name: "Rand Merchant Bank" },
  { code: "090496", name: "Randalpha Microfinance Bank" },
  { code: "090616", name: "Rayyan MFB" },
  { code: "070011", name: "Refuge Mortgage Bank" },
  { code: "090125", name: "Regent Microfinance Bank" },
  { code: "090463", name: "Rehoboth Microfinance Bank" },
  { code: "090173", name: "Reliance Microfinance Bank" },
  { code: "090198", name: "RenMoney Microfinance Bank" },
  { code: "090322", name: "Rephidim Microfinance Bank" },
  { code: "090132", name: "Richway Microfinance Bank" },
  { code: "090515", name: "RIMA Growth Pathway Microfinance Bank" },
  { code: "090547", name: "Rockshield Microfinance Bank" },
  { code: "090138", name: "Royal Exchange Microfinance Bank" },
  { code: "090286", name: "Safe Haven Microfinance Bank" },
  { code: "090006", name: "SafeTrust" },
  { code: "090140", name: "Sagamu Microfinance Bank" },
  { code: "050003", name: "SageGrey Finance Limited" },
  { code: "090513", name: "SEAP Microfinance Bank" },
  { code: "090112", name: "Seed Capital Microfinance Bank" },
  { code: "090369", name: "Seedvest Microfinance Bank" },
  { code: "090502", name: "Shalom Microfinance Bank" },
  { code: "090401", name: "Shepherd Trust Microfinance Bank" },
  { code: "090559", name: "Shield Microfinance Bank" },
  { code: "090558", name: "Shongom Microfinance Bank" },
  { code: "000034", name: "Signature Bank" },
  { code: "120004", name: "SmartCash PSB" },
  { code: "090573", name: "Snow MFB" },
  { code: "090506", name: "Solid Allianze MFB" },
  { code: "090524", name: "Solidrock microfinance Bank" },
  { code: "090325", name: "Sparkle" },
  { code: "100007", name: "Stanbic IBTC @ease wallet" },
  { code: "000021", name: "Standard Chartered" },
  { code: "090162", name: "Stanford Microfinance Bank" },
  { code: "090583", name: "Stateside Microfinance Bank" },
  { code: "090262", name: "Stellas Microfinance Bank" },
  { code: "090305", name: "Sulspap Microfinance Bank" },
  { code: "000022", name: "Suntrust Bank" },
  { code: "090564", name: "Supreme Microfinance Bank" },
  { code: "100023", name: "TagPay" },
  { code: "000026", name: "Taj Bank" },
  { code: "080002", name: "Taj_Pinspay" },
  { code: "090560", name: "Tanadi Microfinance Bank" },
  { code: "090593", name: "Tasued Microfinance Bank" },
  { code: "090115", name: "TCF MFB" },
  { code: "110007", name: "Teamapt Limited" },
  { code: "100010", name: "TeasyMobile" },
  { code: "050007", name: "Tekla Finance Limited" },
  { code: "090373", name: "Think Finance Microfinance Bank" },
  { code: "000025", name: "Titan Trust Bank" },
  { code: "100039", name: "TitanPaystack" },
  { code: "090146", name: "Trident Microfinance Bank" },
  { code: "090525", name: "TripleA Microfinance Bank" },
  { code: "090327", name: "Trust Microfinance Bank" },
  { code: "090005", name: "Trustbond Mortgage Bank" },
  { code: "090276", name: "Trustfund Microfinance Bank" },
  { code: "090315", name: "U & C Microfinance Bank" },
  { code: "090403", name: "UDA Microfinance Bank" },
  { code: "090517", name: "Uhuru Microfinance Bank" },
  { code: "090609", name: "Ummah Microfinance Bank" },
  { code: "090331", name: "UNAAB Microfinance Bank" },
  { code: "090266", name: "Uniben Microfinance Bank" },
  { code: "090193", name: "Unical Microfinance Bank" },
  { code: "090464", name: "Unimaid Microfinance Bank" },
  { code: "090338", name: "UniUyo Microfinance Bank" },
  { code: "090251", name: "UNN MFB" },
  { code: "110015", name: "Vas2nets Limited" },
  { code: "090474", name: "Verdant Microfinance Bank" },
  { code: "090123", name: "Verite Microfinance Bank" },
  { code: "090150", name: "Virtue Microfinance Bank" },
  { code: "090139", name: "Visa Microfinance Bank" },
  { code: "100012", name: "VTNetworks" },
  { code: "090950", name: "Waya Microfinance Bank" },
  { code: "090120", name: "Wetland Microfinance Bank" },
  { code: "090124", name: "Xslnce Microfinance Bank" },
  { code: "090466", name: "YCT Microfinance Bank" },
  { code: "090142", name: "Yes Microfinance Bank" },
  { code: "090252", name: "Yobe Microfinance Bank" },
  { code: "100034", name: "Zenith Eazy Wallet" },
  { code: "100018", name: "ZenithMobile" },
  { code: "090504", name: "Zikora Microfinance Bank" },
  { code: "100025", name: "Zinternet Nigera Limited" },
];

export const wallet = newRouter();

const tierOf = (verified: boolean) => (verified ? "verified" : "unverified");
/** The limits that apply to one person: the tier limits from settings, with anything the admin set on their account taking priority. */
export async function limitsFor(p: { verified: boolean; limit_overrides?: Record<string, number> | null }) {
  const base = (await getSetting("wallet_limits"))[tierOf(p.verified)] ?? {};
  const o = p.limit_overrides ?? {};
  const out: Record<string, number> = { ...base };
  for (const k of ["max_balance", "daily_funding", "daily_withdrawal", "daily_spend"]) if (o[k] != null && Number.isFinite(Number(o[k]))) out[k] = Number(o[k]);
  return out;
}

wallet.get("/wallet", async (c) => {
  const p = c.get("profile");
  const [{ data: w }, { data: entries }, limits] = await Promise.all([
    admin.from("wallets").select("balance_kobo").eq("user_id", p.id).single(),
    admin.from("ledger_entries").select("id, amount_kobo, balance_after, kind, ref, created_at, meta")
      .eq("user_id", p.id).order("id", { ascending: false }).limit(50),
    limitsFor(p),
  ]);
  return c.json({ balance_kobo: w?.balance_kobo ?? 0, limits, entries: entries ?? [] });
});

// ----- bank transfer funding: each customer gets their own account number -----
const VA_DAILY_ATTEMPTS = 3;
const vaPrefix = () => (Deno.env.get("SQUAD_CUSTOMER_PREFIX") ?? "EMART").replace(/[^A-Za-z0-9]/g, "").toUpperCase() || "EMART";
const vaCustomerId = (uid: string) => `${vaPrefix()}_${uid}`;
async function vaAttemptsLeft(uid: string) {
  const since = new Date(Date.now() - 86_400_000).toISOString();
  const { count } = await admin.from("va_attempts").select("id", { count: "exact", head: true }).eq("user_id", uid).gte("created_at", since);
  return Math.max(0, VA_DAILY_ATTEMPTS - (count ?? 0));
}
wallet.get("/wallet/va", async (c) => {
  const uid = c.get("uid");
  const { data } = await admin.from("virtual_accounts").select("account_number, bank_name, account_name").eq("user_id", uid).maybeSingle();
  return c.json({ account: data ?? null, attempts_left: await vaAttemptsLeft(uid) });
});
const properName = (label: string) => z.string().trim().min(1, `Enter your ${label}`).max(40).regex(/^[A-Za-z][A-Za-z '\-]*$/, `${label[0].toUpperCase()}${label.slice(1)} can only have letters`);
wallet.post("/wallet/va", async (c) => {
  const p = c.get("profile");
  if (p.country !== "NG") throw new HttpError(403, "Bank transfer funding is only available in Nigeria for now");
  const { data: ex } = await admin.from("virtual_accounts").select("account_number, bank_name, account_name").eq("user_id", p.id).maybeSingle();
  if (ex) return c.json({ account: ex, attempts_left: await vaAttemptsLeft(p.id) });
  const b = await parseBody(c, z.object({
    bvn: z.string().regex(/^\d{11}$/, "BVN must be 11 digits"),
    dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Enter your date of birth"),
    first_name: properName("first name"),
    middle_name: z.string().trim().max(40).regex(/^[A-Za-z '\-]*$/, "Middle name can only have letters").optional(),
    last_name: properName("last name"),
    gender: z.enum(["1", "2"], { errorMap: () => ({ message: "Select your gender" }) }),
    address: z.string().trim().min(5, "Enter your home address").max(200),
    mobile: z.string().trim().max(20),
    email: z.string().trim().email("Enter a valid email address").max(120),
    consent: z.literal(true, { errorMap: () => ({ message: "Please tick the box to agree" }) }),
  }));
  // date: the form sends yyyy-mm-dd; Squad wants mm/dd/yyyy (month first)
  const [yy, mm, dd] = b.dob.split("-");
  const born = new Date(`${b.dob}T00:00:00Z`);
  if (isNaN(born.getTime()) || Number(yy) < 1900) throw new HttpError(400, "Enter a valid date of birth");
  const adult = new Date(); adult.setUTCFullYear(adult.getUTCFullYear() - 18);
  if (born > adult) throw new HttpError(400, "You must be 18 or older to open an account number");
  // phone: 11 digits starting with 0
  let mobile = b.mobile.replace(/\D/g, "");
  if (mobile.startsWith("234") && mobile.length === 13) mobile = "0" + mobile.slice(3);
  else if (mobile.length === 10) mobile = "0" + mobile;
  if (!/^0\d{10}$/.test(mobile)) throw new HttpError(400, "Enter an 11-digit phone number, for example 08012345678");

  let left = await vaAttemptsLeft(p.id);
  if (left <= 0) throw new HttpError(429, `You have used all ${VA_DAILY_ATTEMPTS} attempts for today. Please try again tomorrow or contact support.`);
  const att = await admin.from("va_attempts").insert({ user_id: p.id, status: "started" }).select("id").single();   // no BVN is ever written here
  left -= 1;
  const finish = (status: string, error?: string) =>
    admin.from("va_attempts").update({ status, error: error ? error.slice(0, 160) : null }).eq("id", att.data?.id ?? "");
  const customerId = vaCustomerId(p.id);
  let acc;
  try {
    acc = await createVirtualAccount({
      customerId, firstName: b.first_name, middleName: b.middle_name || undefined, lastName: b.last_name, mobile,
      email: b.email, bvn: b.bvn, dob: `${mm}/${dd}/${yy}`, gender: b.gender, address: b.address,
    });
  } catch (e) {
    const err = e as Error & { squadStatus?: number };
    const raw = String(err.message || ""), low = raw.toLowerCase();
    await finish("failed", raw);
    if (err.squadStatus === undefined) throw new HttpError(503, "Could not reach the server. Check your connection.");
    if (/address/.test(low) && /required/.test(low)) throw new HttpError(400, "Please fill in your home address.");
    if (/gender/.test(low) && /required/.test(low)) throw new HttpError(400, "Please select your gender.");
    if (/beneficiary/.test(low) || err.squadStatus === 401) throw new HttpError(500, "Please contact support.");
    if (/opening limit|account opening/.test(low)) throw new HttpError(503, "Opening new accounts is temporarily unavailable. Please try again later or contact support.");
    throw new HttpError(400, `We couldn't verify those details with the bank. Check that your BVN, date of birth and names match your bank records. You have ${left} attempt${left === 1 ? "" : "s"} left today.`);
  }
  const fullName = [b.first_name, b.middle_name, b.last_name].filter(Boolean).join(" ").toUpperCase();
  const row = {
    user_id: p.id, account_number: acc.accountNumber, account_name: fullName, customer_identifier: customerId,
    bank_name: BANKS.find((x) => x.code === acc.bankCode)?.name ?? (acc.bankCode === "058" ? "GTBank" : "Bank"),
  };
  const ins = await admin.from("virtual_accounts").insert(row);
  if (ins.error) { await finish("failed", "save failed"); throw new HttpError(500, "Could not save your account number. Try again."); }
  await finish("success");
  // the name Squad checked against the BVN becomes the person's real name on the profile (and is locked from now on)
  const properCase = (s: string) => s.toLowerCase().replace(/(^|[\s'\-])([a-z])/g, (_m, a, ch) => a + ch.toUpperCase());
  const verifiedName = properCase([b.first_name, b.middle_name, b.last_name].filter(Boolean).join(" "));
  await admin.from("profiles").update({ full_name: verifiedName }).eq("id", p.id);
  try { await admin.auth.admin.updateUserById(p.id, { user_metadata: { full_name: verifiedName } }); } catch { /* the profile row is what the app reads */ }
  await audit(p.id, "va.created", p.id, { bank: row.bank_name });   // never log the BVN
  return c.json({ account: { account_number: row.account_number, bank_name: row.bank_name, account_name: row.account_name }, attempts_left: left });
});

wallet.post("/wallet/fund", async (c) => {
  const p = c.get("profile");
  if (p.country !== "NG") throw new HttpError(403, "Wallet funding is only available in Nigeria for now");
  const { amount_kobo } = await parseBody(c, z.object({ amount_kobo: z.number().int().min(1).max(100_000_000) }));
  const rules = await getRules();
  if (amount_kobo < rules.min_fund_kobo) throw new HttpError(400, `The smallest amount you can add is ${money(rules.min_fund_kobo)}`);
  const lim = await limitsFor(p);
  const { data: w } = await admin.from("wallets").select("balance_kobo").eq("user_id", p.id).single();
  if (Number(w?.balance_kobo ?? 0) + amount_kobo > lim.max_balance) throw new HttpError(400, "This would exceed your maximum wallet balance. Verify your account to raise it.");
  if ((await last24hSum(p.id, ["funding"])) + amount_kobo > lim.daily_funding) throw new HttpError(400, "Daily funding limit reached");
  const email = p.email ?? c.get("email");
  if (!email) throw new HttpError(400, "An email address is required to fund your wallet");
  const ref = `EMEFUND${Date.now()}${crypto.randomUUID().slice(0, 8)}`.toUpperCase();
  // The customer pays: the amount they want in the wallet + Ememart's own fee (set in admin) + Squad's charge (added by Squad at checkout).
  // Squad is asked to collect amount + Ememart's fee; the wallet is credited the amount, and Ememart's fee is booked when the payment lands.
  const feesCfg = await getFundingFees();
  const fee_kobo = fundingFee(feesCfg, "checkout", amount_kobo);
  const pay_kobo = amount_kobo + fee_kobo;
  const passCharge = (await getSetting("funding_fees")).pass_squad_charge !== false;
  await admin.from("funding_intents").insert({ ref, user_id: p.id, amount_kobo: pay_kobo, fee_kobo });
  const checkout_url = await initiatePayment({
    ref, email, amountKobo: pay_kobo, name: p.full_name, callbackUrl: Deno.env.get("PAYMENT_CALLBACK_URL"), passCharge,
  });
  return c.json({ ref, checkout_url, fee_kobo, pay_kobo });
});

wallet.get("/wallet/banks", (c) => c.json({ banks: BANKS }));
wallet.get("/wallet/withdrawals", async (c) => {
  const p = c.get("profile");
  const { data } = await admin.from("withdrawals").select("id, amount_kobo, bank_code, account_number, account_name, status, created_at, kind, remark").eq("user_id", p.id).order("created_at", { ascending: false }).limit(100);
  const bank = new Map(BANKS.map((b: any) => [b.code, b.name]));
  return c.json({ withdrawals: (data ?? []).map((w: any) => ({ ...w, bank_name: bank.get(w.bank_code) ?? "Bank", account_number: "******" + String(w.account_number).slice(-4) })) });
});

// ---------- saved bank recipients ("Recents" on the transfer screen) ----------
wallet.get("/wallet/recipients", async (c) => {
  const p = c.get("profile");
  const { data } = await admin.from("bank_recipients").select("id, bank_code, account_number, account_name, nickname, uses, last_used_at").eq("user_id", p.id).order("last_used_at", { ascending: false }).limit(500);
  const bank = new Map(BANKS.map((b: any) => [b.code, b.name]));
  let mine: string | null = null;
  try { mine = (await nameToMatch(p))?.name ?? null; } catch { mine = null; }
  return c.json({ recipients: (data ?? []).map((r: any) => ({ ...r, bank_name: bank.get(r.bank_code) ?? "Bank", own: mine ? namesMatch(r.account_name, mine) : false })) });
});
wallet.delete("/wallet/recipients/:id", async (c) => {
  const p = c.get("profile");
  await admin.from("bank_recipients").delete().eq("id", c.req.param("id")).eq("user_id", p.id);
  return c.json({ ok: true });
});

// ---------- name match: money may only be withdrawn to an account in the user's own (verified) name ----------
const NAME_NOISE = new Set(["MR","MRS","MISS","MS","DR","PROF","CHIEF","ALHAJI","ALHAJA","HON","ENGR","SIR","MADAM","PASTOR","REV","OF","AND","THE"]);
function nameTokens(s: string): string[] {
  return String(s ?? "").toUpperCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Z\s'\-]/g, " ").replace(/['\-]/g, "")
    .split(/\s+/).filter((t) => t.length > 1 && !NAME_NOISE.has(t));
}
/** true when the bank's account name and the expected name share at least two name parts
 *  (or the single part, if the expected name has only one). Order does not matter. */
export function namesMatch(accountName: string, expected: string): boolean {
  const a = new Set(nameTokens(accountName));
  const e = nameTokens(expected);
  if (!a.size || !e.length) return false;
  const hits = e.filter((t) => a.has(t)).length;
  return hits >= Math.min(2, e.length);
}
/** The name we compare against: the BVN-verified name on the dedicated account if there is one,
 *  otherwise the profile name. Returns null when the check is switched off. */
async function nameToMatch(p: Profile): Promise<{ name: string; verified: boolean } | null> {
  let cfg = { enabled: true, require_bvn: false };
  try { cfg = { ...cfg, ...(await getSetting("withdraw_name_match")) }; } catch { /* setting not created yet: use the safe default */ }
  if (!cfg.enabled) return null;
  const { data: va } = await admin.from("virtual_accounts").select("account_name").eq("user_id", p.id).maybeSingle();
  if (va?.account_name) return { name: va.account_name, verified: true };
  if (cfg.require_bvn) throw new HttpError(403, "To withdraw, first get your dedicated account in Fund Wallet. It verifies your name with your BVN.");
  return { name: p.full_name ?? "", verified: false };
}

wallet.post("/wallet/lookup", async (c) => {
  const b = await parseBody(c, z.object({ bank_code: z.string().regex(/^\d{6}$/), account_number: z.string().regex(/^\d{10}$/) }));
  try {
    const account_name = await lookupAccount(b.bank_code, b.account_number);
    const exp = await nameToMatch(c.get("profile"));
    return c.json({ account_name, name_match: exp ? namesMatch(account_name, exp.name) : true });
  }
  catch (e) {
    if (e instanceof LookupUnavailable) throw new HttpError(503, "Bank verification is not available right now. Try again later.");
    throw new HttpError(404, "Account not found");
  }
});

const PLATFORM_WALLET = "00000000-0000-0000-0000-000000000001";
wallet.post("/wallet/withdraw", async (c) => {
  const p = c.get("profile");
  if (p.country !== "NG") throw new HttpError(403, "Withdrawals are only available in Nigeria for now");
  const b = await parseBody(c, z.object({
    amount_kobo: z.number().int().min(1), bank_code: z.string().regex(/^\d{6}$/),
    account_number: z.string().regex(/^\d{10}$/), pin: pinSchema.optional(), bio: bioSchema.optional(),
    remark: z.string().trim().max(60).optional(),
  }));
  await assertPinCooldown(p);
  const rules = await getRules();
  if (b.amount_kobo < rules.min_withdraw_kobo) throw new HttpError(400, `The smallest withdrawal is ${money(rules.min_withdraw_kobo)}`);
  const fees = withdrawFees(b.amount_kobo, rules);
  await confirmWithPinOrBio(p, b);
  const lim = await limitsFor(p);
  const netOut = -(await last24hSum(p.id, ["withdrawal", "withdrawal_reversal"]));
  if (netOut + b.amount_kobo > lim.daily_withdrawal) throw new HttpError(400, "Daily withdrawal limit reached");

  let accountName: string;
  try { accountName = await lookupAccount(b.bank_code, b.account_number); }
  catch (e) {
    if (e instanceof LookupUnavailable) throw new HttpError(503, "Bank verification is not available right now. Your money was not touched. Try again later.");
    throw new HttpError(400, "Could not verify that bank account. Check the bank and account number.");
  }
  const expected = await nameToMatch(p);
  // An account in your own name is a withdrawal. Any other account is a transfer to another person, which needs a verified (BVN) name on your wallet.
  let kind: "withdraw" | "transfer" = "withdraw";
  if (expected && !namesMatch(accountName, expected.name)) {
    let cfgT = { enabled: true };
    try { cfgT = { ...cfgT, ...(await getSetting("bank_transfer_to_others")) }; } catch { /* not created: allowed */ }
    if (!cfgT.enabled) {
      await audit(p.id, "wallet.withdraw_name_mismatch", p.id, { bank_code: b.bank_code, verified_name: expected.verified });
      throw new HttpError(400, `The name on that account (${accountName}) does not match your ${expected.verified ? "verified " : ""}name. You can only withdraw to an account in your own name. Your money was not touched.`);
    }
    if (!expected.verified) throw new HttpError(403, "To send money to another person's bank account, first get your dedicated account number in Fund wallet. It verifies your name with your BVN. Your money was not touched.");
    kind = "transfer";
  }

  const { data: wd, error: wdErr } = await admin.from("withdrawals").insert({
    user_id: p.id, amount_kobo: b.amount_kobo, bank_code: b.bank_code,
    account_number: b.account_number, account_name: accountName,
    squad_fee_kobo: fees.squad, platform_fee_kobo: fees.own, kind, remark: b.remark || null,
  }).select("id").single();
  if (wdErr) throw new HttpError(500, wdErr.message);

  // Daily limit, checked again now that this withdrawal is on record. Requests sent at the same moment each see the others here,
  // so they cannot all slip past the earlier check.
  {
    const since = new Date(Date.now() - 24 * 3600_000).toISOString();
    const { data: recent } = await admin.from("withdrawals").select("amount_kobo").eq("user_id", p.id).in("status", ["pending", "success"]).gte("created_at", since);
    const total = (recent ?? []).reduce((s: number, r: any) => s + Number(r.amount_kobo), 0);
    if (total > lim.daily_withdrawal) {
      await admin.from("withdrawals").update({ status: "failed" }).eq("id", wd.id);
      throw new HttpError(400, "Daily withdrawal limit reached");
    }
  }

  // Debit FIRST (rejects if balance is too low), then send the money. The charges are paid on top of the amount.
  if (fees.total > 0) {
    const { error: chgErr } = await admin.rpc("ledger_post", {
      p_user: p.id, p_amount: -fees.total, p_kind: "adjustment", p_ref: wd.id, p_idem: `wdchg:${wd.id}`, p_meta: { reason: "withdrawal_charges", squad: fees.squad, own: fees.own },
    });
    if (chgErr) {
      await admin.from("withdrawals").update({ status: "failed" }).eq("id", wd.id);
      throw new HttpError(400, `Insufficient balance. You need ${money(b.amount_kobo + fees.total)}: ${money(b.amount_kobo)} plus ${money(fees.total)} in charges`);
    }
  }
  const { error: debitErr } = await admin.rpc("ledger_post", {
    p_user: p.id, p_amount: -b.amount_kobo, p_kind: "withdrawal", p_ref: wd.id, p_idem: `wd:${wd.id}`,
  });
  if (debitErr) {
    if (fees.total > 0) await admin.rpc("ledger_post", { p_user: p.id, p_amount: fees.total, p_kind: "adjustment", p_ref: wd.id, p_idem: `wdchgback:${wd.id}`, p_meta: { reason: "withdrawal_charges_returned" } });
    await admin.from("withdrawals").update({ status: "failed" }).eq("id", wd.id);
    throw new HttpError(400, `Insufficient balance. You need ${money(b.amount_kobo + fees.total)}: ${money(b.amount_kobo)} plus ${money(fees.total)} in charges`);
  }

  // Ememart's own charge goes to the platform wallet (taken back if the transfer fails)
  if (fees.own > 0) await admin.rpc("ledger_post", { p_user: PLATFORM_WALLET, p_amount: fees.own, p_kind: "adjustment", p_ref: wd.id, p_idem: `wdfee:${wd.id}`, p_meta: { reason: "withdrawal_fee" } });
  const ref = transferRef(wd.id);
  await admin.from("withdrawals").update({ squad_ref: ref }).eq("id", wd.id);
  let status: "success" | "failed" | "pending" = "pending";
  try {
    const r = await transfer({ ref, amountKobo: b.amount_kobo, bankCode: b.bank_code, accountNumber: b.account_number, accountName, remark: `Ememart withdrawal ${wd.id.slice(0, 8)}` });
    const code = Number(r.data?.status ?? r.httpStatus);
    if (code === 200) status = "success";
    else if ([400, 412, 422].includes(code)) status = "failed";   // definite failure
    // anything else (424 timeout, network) stays pending; the jobs function re-queries it
  } catch { /* stays pending */ }

  if (status === "failed") {
    await admin.rpc("ledger_post", { p_user: p.id, p_amount: b.amount_kobo, p_kind: "withdrawal_reversal", p_ref: wd.id, p_idem: `wdrev:${wd.id}` });
    if (fees.total > 0) await admin.rpc("ledger_post", { p_user: p.id, p_amount: fees.total, p_kind: "adjustment", p_ref: wd.id, p_idem: `wdchgback:${wd.id}`, p_meta: { reason: "withdrawal_charges_returned" } });
    if (fees.own > 0) await admin.rpc("ledger_post", { p_user: PLATFORM_WALLET, p_amount: -fees.own, p_kind: "adjustment", p_ref: wd.id, p_idem: `wdfeerev:${wd.id}`, p_meta: { reason: "withdrawal_fee_returned" } });
  }
  await admin.from("withdrawals").update({ status }).eq("id", wd.id);
  const bankLabel = `${BANKS.find((x) => x.code === b.bank_code)?.name ?? "Bank"} ******${b.account_number.slice(-4)}`;
  if (status === "success") await queueEmail(p.id, "withdrawal", { amount: money(b.amount_kobo), bank: bankLabel });
  if (status === "failed") await queueEmail(p.id, "withdrawal_failed", { amount: money(b.amount_kobo), bank: bankLabel });
  await audit(p.id, "wallet.withdraw", wd.id, { status, amount: b.amount_kobo, kind });
  if (status !== "failed") {
    // remember this account so it shows under "Recents" next time
    const { data: rc } = await admin.from("bank_recipients").select("id, uses").eq("user_id", p.id).eq("bank_code", b.bank_code).eq("account_number", b.account_number).maybeSingle();
    if (rc) await admin.from("bank_recipients").update({ account_name: accountName, uses: (rc.uses ?? 0) + 1, last_used_at: new Date().toISOString() }).eq("id", rc.id);
    else await admin.from("bank_recipients").insert({ user_id: p.id, bank_code: b.bank_code, account_number: b.account_number, account_name: accountName });
  }
  if (status === "failed") throw new HttpError(502, "Transfer failed. Your money was returned to your wallet.");
  return c.json({ id: wd.id, status, kind, account_name: accountName, fee_kobo: fees.total, received_kobo: b.amount_kobo, charged_kobo: b.amount_kobo + fees.total });
});

export const orders = newRouter();

async function releaseHoursFor(o: any): Promise<number> {
  const s = await getSetting("escrow");
  const food = o?.item_snapshot?.type === "food";
  return Number((food ? s.auto_release_hours_food : s.auto_release_hours) ?? s.auto_release_hours ?? 24);
}

async function placeFor(buyer: string, post: any, qty: number, amountKobo: number, extraSnapshot: Record<string, unknown> = {}, extra: { delivery_fee_kobo?: number; address?: string; note?: string } = {}) {
  if (post.author_id === buyer) throw new HttpError(400, "You cannot buy your own item");
  const { count } = await admin.from("orders").select("id", { count: "exact", head: true }).eq("buyer_id", buyer).not("status", "in", "(refunded,cancelled)");
  const { data: seller0 } = await admin.from("public_profiles").select("full_name").eq("id", post.author_id).maybeSingle();
  const { data: seller } = await admin.from("profiles").select("full_name, status").eq("id", post.author_id).single();
  if (seller?.status !== "active") throw new HttpError(400, "This seller is unavailable");
  const snapshot = {
    title: post.title, description: post.description, price_kobo: post.price_kobo, quantity: qty,
    type: post.type, image: post.images?.[0] ?? null, seller_name: seller0?.full_name ?? seller.full_name, ...extraSnapshot,
  };
  const { data, error } = await admin.rpc("place_order", {
    p_buyer: buyer, p_seller: post.author_id, p_post: post.id, p_snapshot: snapshot,
    p_amount: amountKobo, p_first_order: (count ?? 0) === 0,
  });
  if (error) throw new HttpError(400, error.message.includes("check") ? "Insufficient wallet balance" : error.message);
  const escSet = await getSetting("escrow");
  const isBooking = extraSnapshot.booking === true;   // bookings have their own accept step, so no 30-minute timer
  await admin.from("orders").update({
    quantity: qty, delivery_fee_kobo: extra.delivery_fee_kobo ?? 0, delivery_address: extra.address ?? null, note: extra.note ?? null,
    accept_by: isBooking ? null : new Date(Date.now() + Number(escSet.accept_minutes ?? 30) * 60_000).toISOString(),
    accepted_at: isBooking ? new Date().toISOString() : null,
  }).eq("id", data as string);
  if (post.extra && post.extra.qty !== undefined) await admin.rpc("decrement_post_qty", { p_post: post.id, p_n: qty });
  return data as string;
}

async function visiblePost(id: string) {
  const { data } = await admin.from("posts").select("*").eq("id", id).maybeSingle();
  if (!data || (data.expires_at && new Date(data.expires_at) <= new Date())) throw new HttpError(404, "Post not found or expired");
  if (data.closes_at && new Date(data.closes_at) <= new Date()) throw new HttpError(400, "This food post is closed. Message the Partner to ask for a new meal.");
  if (!data.price_kobo) throw new HttpError(400, "This post has no price");
  return data;
}

// Price one unit costs: the flash price counts only if the seller typed one and it is really lower. Nothing is ever discounted automatically.
function unitPriceKobo(post: any): number {
  const normal = Number(post.price_kobo);
  const fp = Math.round(Number(post.extra?.flashPrice) * 100);
  return post.extra?.flashSale && fp > 0 && fp < normal ? fp : normal;
}
// Delivery fee: exactly what the seller typed on the post (naira). No fee typed, or pickup only = no fee. No default amount.
function postDeliveryKobo(post: any, zone?: string): number {
  if (/pickup only|i come to you/i.test(String(post.extra?.deliveryMethod ?? ""))) return 0;
  const zones = Array.isArray(post.extra?.deliveryZones) ? post.extra.deliveryZones : [];
  if (zones.length) {
    const hit = zones.find((z: any) => String(z?.area ?? "").trim().toLowerCase() === String(zone ?? "").trim().toLowerCase());
    if (!hit) throw new HttpError(400, "Choose one of the seller's delivery areas");
    const zf = Number(hit.fee);
    return Number.isFinite(zf) && zf >= 0 ? Math.min(Math.round(zf * 100), 2_000_000) : 0;
  }
  const f = Number(post.extra?.deliveryFee);
  return Number.isFinite(f) && f > 0 ? Math.min(Math.round(f * 100), 2_000_000) : 0;
}

orders.post("/orders", async (c) => {
  const p = c.get("profile");
  const b = await parseBody(c, z.object({
    post_id: z.string().uuid(), quantity: z.number().int().min(1).max(100).default(1), pin: pinSchema.optional(), bio: bioSchema.optional(),
    delivery_fee_kobo: z.number().int().min(0).max(2_000_000).optional(),   // ignored: the fee comes from the seller's post, never from the phone
    address: z.string().min(3).max(300), delivery_zone: z.string().max(80).optional(), note: z.string().max(500).optional(),
    group_id: z.string().uuid().optional(),
  }));
  await confirmWithPinOrBio(p, b);
  const post = await visiblePost(b.post_id);
  let deliveryKobo = b.group_id ? 0 : postDeliveryKobo(post, b.delivery_zone);
  let address = b.address;
  let grp: any = null;
  if (b.group_id) {
    const { data: g } = await admin.from("group_orders").select("*").eq("id", b.group_id).maybeSingle();
    if (!g || g.status !== "open") throw new HttpError(400, "This group order is closed");
    if (g.post_id !== post.id) throw new HttpError(400, "This group is for a different item");
    grp = g; address = g.address;
    if (g.host_id !== p.id) deliveryKobo = 0;   // one delivery for the group: only the host pays the fee
    else {
      const { count: hostDone } = await admin.from("group_members").select("user_id", { count: "exact", head: true }).eq("group_id", g.id).eq("user_id", p.id).not("order_id", "is", null);
      if ((hostDone ?? 0) > 0) deliveryKobo = 0; else deliveryKobo = postDeliveryKobo(post, b.delivery_zone);
    }
  }
  if (post.type === "booking") throw new HttpError(400, "Use /bookings for pre-orders");
  if (post.extra && post.extra.qty !== undefined && Number(post.extra.qty) < b.quantity) throw new HttpError(400, "Not enough portions left");
  const unit = unitPriceKobo(post);
  await assertDailySpend(p, unit * b.quantity + deliveryKobo);
  const id = await placeFor(p.id, post, b.quantity, unit * b.quantity + deliveryKobo, { delivery_fee_kobo: deliveryKobo },
    { delivery_fee_kobo: deliveryKobo, address, note: b.note });
  if (grp) {
    await admin.from("orders").update({ group_id: grp.id }).eq("id", id);
    await admin.from("group_members").upsert({ group_id: grp.id, user_id: p.id, order_id: id });
    if (grp.host_id !== p.id) await notify(grp.host_id, "group_join", "Group order", `${p.full_name || "Someone"} joined "${grp.name}".`, { group: grp.id });
  }
  const { data: bal } = await admin.from("wallets").select("balance_kobo").eq("user_id", p.id).single();
  const accMin = Number((await getSetting("escrow")).accept_minutes ?? 30);
  const heldKobo = await ledgerAbs(id, p.id, "escrow_hold");
  await notify(p.id, "escrow_held", "Payment held in escrow", `${money(heldKobo)} is held safely until your order is delivered.`, { order: id });
  await queueEmail(p.id, "escrow_held", { order_ref: shortRef(id), amount: money(heldKobo) });
  await queueEmail(post.author_id, "new_order", { order_ref: shortRef(id), amount: money(unit * b.quantity) });
  await notify(post.author_id, "new_order", "New order", `${p.full_name || "A buyer"} ordered "${post.title}". Accept or decline within ${accMin} minutes, or the customer is refunded.`, { order: id });
  return c.json({ id, balance_kobo: bal?.balance_kobo ?? 0 }, 201);
});

orders.post("/groups", async (c) => {
  const p = c.get("profile");
  const b = await parseBody(c, z.object({ name: z.string().min(1).max(60), post_id: z.string().uuid(), address: z.string().min(3).max(300) }));
  const post = await visiblePost(b.post_id);
  if (post.author_id === p.id) throw new HttpError(400, "You cannot order from your own post");
  const { data, error } = await admin.from("group_orders").insert({ host_id: p.id, name: b.name, post_id: post.id, address: b.address }).select("id").single();
  if (error) throw new HttpError(400, error.message);
  return c.json({ id: data.id }, 201);
});
orders.get("/groups/:id", async (c) => {
  const { data: g } = await admin.from("group_orders").select("id, host_id, name, post_id, address, status, created_at").eq("id", c.req.param("id")).maybeSingle();
  if (!g) throw new HttpError(404, "Group not found");
  const { data: m } = await admin.from("group_members").select("user_id, order_id, created_at").eq("group_id", g.id);
  const ids = [g.host_id, ...(m ?? []).map((x: any) => x.user_id)];
  const { data: names } = await admin.from("profiles").select("id, full_name").in("id", ids);
  const nm = (id: string) => (names ?? []).find((n: any) => n.id === id)?.full_name ?? "Member";
  return c.json({ ...g, host_name: nm(g.host_id), members: (m ?? []).map((x: any) => ({ user_id: x.user_id, name: nm(x.user_id), ordered: !!x.order_id })) });
});
orders.post("/groups/:id/close", async (c) => {
  const p = c.get("profile");
  const { data } = await admin.from("group_orders").update({ status: "closed" }).eq("id", c.req.param("id")).eq("host_id", p.id).select("id").maybeSingle();
  if (!data) throw new HttpError(404, "Group not found");
  return c.json({ ok: true });
});
orders.get("/orders", async (c) => {
  const uid = c.get("uid");
  const { data } = await admin.from("orders").select("*").or(`buyer_id.eq.${uid},seller_id.eq.${uid}`).order("created_at", { ascending: false }).limit(100);
  const ids = [...new Set((data ?? []).flatMap((o: any) => [o.buyer_id, o.seller_id]))];
  const { data: profs } = ids.length ? await admin.from("public_profiles").select("id, full_name, area").in("id", ids) : { data: [] };
  const name = new Map((profs ?? []).map((p: any) => [p.id, p]));
  // Only the Customer is shown the delivery code. Partners and Riders never receive it.
  const mine = (data ?? []).filter((o: any) => o.buyer_id === uid && ["held", "delivered"].includes(o.status)).map((o: any) => o.id);
  const { data: codes } = mine.length ? await admin.from("order_codes").select("order_id, code").in("order_id", mine) : { data: [] };
  const codeOf = new Map((codes ?? []).map((r: any) => [r.order_id, r.code]));
  const { data: realNames } = ids.length ? await admin.from("profiles").select("id, full_name").in("id", ids) : { data: [] };
  const real = new Map((realNames ?? []).map((r: any) => [r.id, r.full_name]));
  const realIfDiff = (id: string) => { const r = real.get(id), d = name.get(id)?.full_name; return r && d && r !== d ? r : null; };
  const out = (data ?? []).map((o: any) => ({ ...o, buyer_name: name.get(o.buyer_id)?.full_name ?? "", seller_name: name.get(o.seller_id)?.full_name ?? "", seller_real_name: realIfDiff(o.seller_id), delivery_code: codeOf.get(o.id) ?? null }));
  return c.json({ orders: out });
});

async function myOrder(id: string, uid: string) {
  const { data } = await admin.from("orders").select("*").eq("id", id).maybeSingle();
  if (!data || (data.buyer_id !== uid && data.seller_id !== uid)) throw new HttpError(404, "Order not found");
  return data;
}

// Seller says the item/service was delivered; starts the auto-release timer
orders.post("/orders/:id/deliver", async (c) => {
  const o = await myOrder(c.req.param("id"), c.get("uid"));
  if (o.seller_id !== c.get("uid")) throw new HttpError(403, "Only the seller can mark delivery");
  if (o.status !== "held") throw new HttpError(400, `Order is ${o.status}`);
  if (!o.accepted_at) throw new HttpError(400, "Accept the order first");
  const hours = await releaseHoursFor(o);
  await admin.from("orders").update({
    status: "delivered", delivered_at: new Date().toISOString(),
    auto_release_at: new Date(Date.now() + hours * 3600_000).toISOString(),
  }).eq("id", o.id);
  await notify(o.buyer_id, "order_delivered", "Order delivered?", `Confirm to release payment, or it releases automatically in ${hours} hours. Open a dispute if there is a problem.`, { order: o.id });
  return c.json({ ok: true });
});

// The Partner (or the Rider, when one is assigned) enters the Customer's 6-digit code at handover.
// A correct code releases the payment immediately. Five wrong tries lock the code.
orders.post("/orders/:id/handover", async (c) => {
  const uid = c.get("uid");
  const b = await parseBody(c, z.object({ code: z.string().regex(/^\d{6}$/, "Enter the 6-digit code") }));
  const { data: o } = await admin.from("orders").select("*").eq("id", c.req.param("id")).maybeSingle();
  if (!o) throw new HttpError(404, "Order not found");
  const isRider = !!o.rider_id && o.rider_id === uid;
  const isSeller = o.seller_id === uid && !o.rider_id;
  if (!isRider && !isSeller) throw new HttpError(403, "Only the Partner or Rider handing over this order can enter the code");
  if (!["held", "delivered"].includes(o.status)) throw new HttpError(400, `Order is ${o.status}`);
  if (o.delivery_status !== "on_the_way" && o.prep_status !== "on_the_way") throw new HttpError(400, "The order is not on its way yet");
  const { data: row } = await admin.from("order_codes").select("code, attempts").eq("order_id", o.id).maybeSingle();
  if (!row) throw new HttpError(400, "There is no delivery code for this order yet");
  if (row.attempts >= 5) throw new HttpError(429, "Too many wrong codes. Ask the customer to confirm delivery in their app instead.");
  if (row.code !== b.code) {
    await admin.from("order_codes").update({ attempts: row.attempts + 1 }).eq("order_id", o.id);
    throw new HttpError(400, `Wrong code. ${4 - row.attempts} ${4 - row.attempts === 1 ? "try" : "tries"} left.`);
  }
  const { error } = await admin.rpc("release_order", { p_order: o.id });
  if (error) throw new HttpError(500, error.message);
  await flushEmails();
  const now = new Date().toISOString();
  await admin.from("orders").update({ delivery_status: "delivered", delivered_at: o.delivered_at ?? now, ...(isRider ? { rider_delivered_at: now } : {}) }).eq("id", o.id);
  await notify(o.buyer_id, "order_delivered", "Order delivered", "Your delivery code was entered and the payment has been released to the Partner.", { order: o.id });
  await audit(uid, "order.handover_code", o.id);
  return c.json({ ok: true });
});

// Buyer confirms: money goes to seller
orders.post("/orders/:id/confirm", async (c) => {
  const o = await myOrder(c.req.param("id"), c.get("uid"));
  if (o.buyer_id !== c.get("uid")) throw new HttpError(403, "Only the buyer can confirm");
  if (!["held", "delivered"].includes(o.status)) throw new HttpError(400, `Order is ${o.status}`);
  const { error } = await admin.rpc("release_order", { p_order: o.id });
  if (error) throw new HttpError(500, error.message);
  await flushEmails();
  return c.json({ ok: true });
});

// Cancel: the seller any time while held, or the Customer until the Partner accepts. Buyer is fully refunded.
orders.post("/orders/:id/cancel", async (c) => {
  const o = await myOrder(c.req.param("id"), c.get("uid"));
  const byBuyer = o.buyer_id === c.get("uid");
  if (!byBuyer && o.seller_id !== c.get("uid")) throw new HttpError(403, "Not your order");
  if (o.status !== "held") throw new HttpError(400, `Order is ${o.status}`);
  // A Customer can cancel at any time until the Partner accepts. After that, only the Partner can cancel.
  if (byBuyer && o.accepted_at) throw new HttpError(400, "The Partner has already accepted this order. Message them, or open a dispute if there is a problem.");
  const { error } = await admin.rpc("refund_order", { p_order: o.id });
  if (error) throw new HttpError(500, error.message);
  await flushEmails();
  if (byBuyer) {
    await notify(o.seller_id, "order_cancelled", "Order cancelled", "The customer cancelled before you accepted. No action needed.", { order: o.id });
    await queueEmail(o.seller_id, "order_cancelled", { order_ref: shortRef(o.id), amount: money(Number(o.amount_kobo)) });
    await notify(o.buyer_id, "order_cancelled", "Order cancelled", "You cancelled. Your money is back in your wallet in full.", { order: o.id });
    await audit(c.get("uid"), "order.cancelled_by_buyer", o.id);
  } else {
    await notify(o.buyer_id, "order_cancelled", "Order cancelled", "The seller cancelled. You have been refunded.", { order: o.id });
  }
  return c.json({ ok: true });
});

// Partner declines a new order: the customer is refunded straight away
orders.post("/orders/:id/decline", async (c) => {
  const o = await myOrder(c.req.param("id"), c.get("uid"));
  if (o.seller_id !== c.get("uid")) throw new HttpError(403, "Only the seller can decline");
  if (o.status !== "held" || o.accepted_at) throw new HttpError(400, "This order can no longer be declined");
  const { error } = await admin.rpc("refund_order", { p_order: o.id });
  if (error) throw new HttpError(500, error.message);
  await flushEmails();
  await notify(o.buyer_id, "order_declined", "Order declined", "The Partner could not take your order. Your money is back in your wallet.", { order: o.id });
  await audit(c.get("uid"), "order.declined", o.id);
  return c.json({ ok: true });
});

orders.post("/orders/:id/dispute", async (c) => {
  const uid = c.get("uid");
  const o = await myOrder(c.req.param("id"), uid);
  const b = await parseBody(c, z.object({ reason: z.string().min(10).max(2000) }));
  if (!["held", "delivered"].includes(o.status)) throw new HttpError(400, `Order is ${o.status}`);
  if (!o.accepted_at) throw new HttpError(400, "The Partner has not accepted yet. If they do not accept in time, you are refunded automatically.");
  const replyHours = Number((await getSetting("escrow")).dispute_reply_hours ?? 24);
  const { data, error } = await admin.from("disputes").insert({ order_id: o.id, opened_by: uid, reason: b.reason, reply_by: new Date(Date.now() + replyHours * 3600_000).toISOString() }).select("id").single();
  if (error) throw new HttpError(400, error.message);
  await admin.from("orders").update({ status: "disputed", auto_release_at: null }).eq("id", o.id);
  await notify(uid === o.buyer_id ? o.seller_id : o.buyer_id, "dispute_opened", "A dispute was opened", `Please reply with your side and any evidence within ${replyHours} hours. Support will review.`, { dispute: data.id, order: o.id });
  const otherId = uid === o.buyer_id ? o.seller_id : o.buyer_id;
  await queueEmail(otherId, "dispute_against", { order_ref: shortRef(o.id), amount: money(Number(o.amount_kobo)), other_party: String(c.get("profile")?.full_name || "The other party"), reason: String(b.reason).slice(0, 300) });
  await audit(uid, "dispute.opened", data.id);
  return c.json({ id: data.id }, 201);
});

orders.post("/disputes/:id/evidence", async (c) => {
  const uid = c.get("uid");
  const b = await parseBody(c, z.object({ path: z.string(), note: z.string().max(1000).optional() }));
  if (!b.path.startsWith(uid + "/")) throw new HttpError(400, "File must be in your own folder");
  const { data: d } = await admin.from("disputes").select("id, status, order_id").eq("id", c.req.param("id")).maybeSingle();
  if (!d) throw new HttpError(404, "Dispute not found");
  await myOrder(d.order_id, uid); // must be a party
  if (!["open", "under_review"].includes(d.status)) throw new HttpError(400, "Dispute is closed");
  await admin.from("dispute_evidence").insert({ dispute_id: d.id, uploaded_by: uid, path: b.path, note: b.note });
  return c.json({ ok: true }, 201);
});

// ---------- pre-order bookings ----------
orders.post("/bookings", async (c) => {
  const p = c.get("profile");
  const b = await parseBody(c, z.object({
    post_id: z.string().uuid(), event_at: z.string().datetime(), quantity: z.number().int().min(1).max(10000),
    pay: z.enum(["deposit", "full"]).default("deposit"), note: z.string().max(1000).optional(), pin: pinSchema.optional(), bio: bioSchema.optional(),
  }));
  await confirmWithPinOrBio(p, b);
  const post = await visiblePost(b.post_id);
  if (post.type !== "booking") throw new HttpError(400, "This post does not take bookings");
  const when = new Date(b.event_at);
  const leadHours = Number(post.booking_meta?.lead_hours ?? 24);
  if (when.getTime() < Date.now() + leadHours * 3600_000) throw new HttpError(400, `Book at least ${leadHours} hours ahead`);
  if (b.quantity < Number(post.booking_meta?.min_qty ?? 1)) throw new HttpError(400, "Quantity is below the vendor's minimum");
  const total = Number(post.price_kobo) * b.quantity;
  const depositPct = Math.min(100, Math.max(0, Number(post.booking_meta?.deposit_pct ?? 30)));
  const deposit = b.pay === "full" ? total : Math.max(1, Math.floor((total * depositPct) / 100));
  await assertDailySpend(p, deposit);
  const orderId = await placeFor(p.id, post, b.quantity, deposit, { booking: true, total_kobo: total, event_at: b.event_at });
  const { data, error } = await admin.from("bookings").insert({
    post_id: post.id, vendor_snapshot: { title: post.title, price_kobo: post.price_kobo },
    buyer_id: p.id, vendor_id: post.author_id, event_at: b.event_at, quantity: b.quantity,
    total_kobo: total, deposit_kobo: deposit, note: b.note, order_id: orderId,
  }).select("id").single();
  if (error) throw new HttpError(500, error.message);
  await notify(post.author_id, "booking_request", "New booking request", `${p.full_name || "A buyer"} wants "${post.title}" on ${when.toDateString()}.`, { booking: data.id });
  return c.json({ id: data.id, order_id: orderId, deposit_kobo: deposit, total_kobo: total }, 201);
});

orders.get("/bookings", async (c) => {
  const uid = c.get("uid");
  const { data } = await admin.from("bookings").select("*").or(`buyer_id.eq.${uid},vendor_id.eq.${uid}`).order("event_at", { ascending: false }).limit(100);
  return c.json({ bookings: data ?? [] });
});

orders.post("/bookings/:id/respond", async (c) => {
  const uid = c.get("uid");
  const { accept } = await parseBody(c, z.object({ accept: z.boolean() }));
  const { data: bk } = await admin.from("bookings").select("*").eq("id", c.req.param("id")).maybeSingle();
  if (!bk || bk.vendor_id !== uid) throw new HttpError(404, "Booking not found");
  if (bk.status !== "requested") throw new HttpError(400, `Booking is ${bk.status}`);
  if (accept) {
    await admin.from("bookings").update({ status: "accepted" }).eq("id", bk.id);
  } else {
    await admin.rpc("refund_order", { p_order: bk.order_id });
    await admin.from("bookings").update({ status: "declined" }).eq("id", bk.id);
  }
  await notify(bk.buyer_id, accept ? "booking_accepted" : "booking_declined", accept ? "Booking accepted" : "Booking declined", accept ? "Your deposit is held safely until the order is fulfilled." : "The vendor declined. You have been refunded.", { booking: bk.id });
  return c.json({ ok: true });
});

// Vendor marks the booking fulfilled -> buyer confirms (or auto-release after the window)
orders.post("/bookings/:id/fulfil", async (c) => {
  const uid = c.get("uid");
  const { data: bk } = await admin.from("bookings").select("*").eq("id", c.req.param("id")).maybeSingle();
  if (!bk || bk.vendor_id !== uid) throw new HttpError(404, "Booking not found");
  if (bk.status !== "accepted") throw new HttpError(400, `Booking is ${bk.status}`);
  const hours = (await getSetting("escrow")).auto_release_hours as number;
  await admin.from("orders").update({
    status: "delivered", delivered_at: new Date().toISOString(),
    auto_release_at: new Date(Date.now() + hours * 3600_000).toISOString(),
  }).eq("id", bk.order_id).eq("status", "held");
  await admin.from("bookings").update({ status: "fulfilled" }).eq("id", bk.id);
  await notify(bk.buyer_id, "order_delivered", "Booking fulfilled?", "Confirm to release the payment, or open a dispute.", { order: bk.order_id });
  return c.json({ ok: true });
});

export const market = newRouter();
const PLATFORM = "00000000-0000-0000-0000-000000000001";

market.post("/boosts", async (c) => {
  const p = c.get("profile");
  const b = await parseBody(c, z.object({ post_id: z.string().uuid(), hours: z.number().int(), pin: pinSchema.optional(), bio: bioSchema.optional() }));
  await confirmWithPinOrBio(p, b);
  const prices = await getSetting<Record<string, number>>("boost_prices");
  const base = prices[String(b.hours)];
  const price = base && (p.tier === "pro" || p.tier === "premium") ? Math.floor(base * (100 - (await getRules()).boost_discount_pct) / 100) : base;
  if (!price) throw new HttpError(400, `Choose one of: ${Object.keys(prices).join(", ")} hours`);
  await assertDailySpend(p, price);
  const { data: post } = await admin.from("posts").select("id, author_id, promoted_until").eq("id", b.post_id).maybeSingle();
  if (!post || post.author_id !== p.id) throw new HttpError(404, "Post not found");
  const id = crypto.randomUUID();
  const { error } = await admin.rpc("ledger_post", { p_user: p.id, p_amount: -price, p_kind: "boost", p_ref: post.id, p_idem: `boost:${id}` });
  if (error) throw new HttpError(400, "Insufficient wallet balance");
  await admin.rpc("ledger_post", { p_user: PLATFORM, p_amount: price, p_kind: "boost", p_ref: post.id, p_idem: `boost-in:${id}` });
  const start = post.promoted_until && new Date(post.promoted_until) > new Date() ? new Date(post.promoted_until) : new Date();
  const ends = new Date(start.getTime() + b.hours * 3600_000);
  await admin.from("boosts").insert({ post_id: post.id, user_id: p.id, hours: b.hours, price_kobo: price, starts_at: start.toISOString(), ends_at: ends.toISOString() });
  await admin.from("posts").update({ promoted_until: ends.toISOString() }).eq("id", post.id);
  return c.json({ promoted_until: ends.toISOString() });
});

// Vendor tier, paid monthly from the wallet
market.post("/tier", async (c) => {
  const p = c.get("profile");
  const b = await parseBody(c, z.object({ tier: z.enum(["free", "pro", "premium"]), pin: pinSchema.optional(), bio: bioSchema.optional() }));
  if (b.tier === "free") {
    await admin.from("profiles").update({ tier: "free", tier_expires_at: null }).eq("id", p.id);
    return c.json({ tier: "free" });
  }
  await confirmWithPinOrBio(p, b);
  const price = (await getSetting<Record<string, number>>("vendor_tiers"))[b.tier];
  await assertDailySpend(p, price);
  const id = crypto.randomUUID();
  const { error } = await admin.rpc("ledger_post", { p_user: p.id, p_amount: -price, p_kind: "tier", p_ref: b.tier, p_idem: `tier:${id}` });
  if (error) throw new HttpError(400, "Insufficient wallet balance");
  await admin.rpc("ledger_post", { p_user: PLATFORM, p_amount: price, p_kind: "tier", p_ref: b.tier, p_idem: `tier-in:${id}` });
  const expires = new Date(Date.now() + 30 * 24 * 3600_000).toISOString();
  await admin.from("profiles").update({ tier: b.tier, tier_expires_at: expires }).eq("id", p.id);
  return c.json({ tier: b.tier, expires_at: expires });
});

export const adminRoutes = newRouter();

type Role = "super_admin" | "verification_reviewer" | "support" | "finance";
const PERMS: Record<string, Role[]> = {
  verification: ["super_admin", "verification_reviewer"],
  disputes: ["super_admin", "support"],
  users: ["super_admin", "support", "verification_reviewer"],
  finance: ["super_admin", "finance"],
  super: ["super_admin"],
  broadcast: ["super_admin", "support"],
};

// Every /admin/* request must come from someone in admin_users with a suitable role.
adminRoutes.use("/admin/*", async (c, next) => {
  const { data } = await admin.from("admin_users").select("role").eq("user_id", c.get("uid")).maybeSingle();
  if (!data) throw new HttpError(403, "Not an admin");
  // Two-step sign-in: when switched on, an admin must have confirmed a code from their authenticator app in this session.
  if ((await getSecurity()).admin_require_mfa) {
    let aal = "aal1";
    try {
      const tok = (c.req.header("Authorization") ?? "").replace(/^Bearer /i, "").split(".")[1] ?? "";
      aal = JSON.parse(atob(tok.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(tok.length / 4) * 4, "="))).aal ?? "aal1";
    } catch { /* treated as aal1 */ }
    if (aal !== "aal2") throw new HttpError(403, "mfa_required");
  }
  c.set("adminRole", data.role);
  await next();
});
function need(c: any, area: keyof typeof PERMS) {
  const role = c.get("adminRole") as Role;
  if (!PERMS[area].includes(role)) throw new HttpError(403, "Your admin role cannot do this");
  return role;
}

async function ledgerAbs(orderId: string, userId: string, kind: string): Promise<number> {
  const { data } = await admin.from("ledger_entries").select("amount_kobo").eq("ref", orderId).eq("user_id", userId).eq("kind", kind).limit(1).maybeSingle();
  return Math.abs(Number(data?.amount_kobo ?? 0));
}
const naira = (kobo: number) => "\u20A6" + Math.round(kobo / 100).toLocaleString("en-NG");

// ----- order timing and fees (editable in the admin Settings tab) -----
adminRoutes.put("/admin/settings/escrow", async (c) => {
  need(c, "finance");
  const n = (min: number, max: number) => z.number().int().min(min).max(max).optional();
  const b = await parseBody(c, z.object({
    fee_buyer: n(0, 100_000), fee_seller: n(0, 500_000), first_order_discount: n(0, 500_000), rider_fee_bps: n(0, 5000),
    accept_minutes: n(5, 240), accept_reminder_minutes: n(1, 239), auto_release_hours: n(1, 168), auto_release_hours_food: n(1, 168),
    deliver_hours_food: n(1, 72), deliver_hours_other: n(1, 336), dispute_reply_hours: n(1, 168), release_reminder_hours: n(0, 48),
  }));
  const cur = await getSetting("escrow");
  const next = { ...cur, ...Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)) } as Record<string, number>;
  if (next.accept_reminder_minutes >= next.accept_minutes) throw new HttpError(400, "The reminder must come before the accept time runs out");
  const { error } = await admin.from("app_settings").upsert({ key: "escrow", value: next, updated_at: new Date().toISOString() });
  if (error) throw new HttpError(400, error.message);
  await audit(c.get("uid"), "settings.escrow_updated", "escrow", { before: cur, after: next });
  return c.json({ ok: true, settings: next });
});

// ----- wallet limits and rules (editable in the admin Settings tab) -----
adminRoutes.put("/admin/settings/wallet_limits", async (c) => {
  need(c, "finance");
  const kobo = z.number().int().min(0).max(10_000_000_000);
  const tier = z.object({ max_balance: kobo, daily_funding: kobo, daily_withdrawal: kobo, daily_spend: kobo });
  const b = await parseBody(c, z.object({ unverified: tier, verified: tier }));
  const cur = await getSetting("wallet_limits");
  const { error } = await admin.from("app_settings").upsert({ key: "wallet_limits", value: b, updated_at: new Date().toISOString() });
  if (error) throw new HttpError(400, error.message);
  await audit(c.get("uid"), "settings.wallet_limits_updated", "wallet_limits", { before: cur, after: b });
  return c.json({ ok: true, settings: b });
});
adminRoutes.put("/admin/settings/security", async (c) => {
  need(c, "super");
  const b = await parseBody(c, z.object({ admin_require_mfa: z.boolean(), pin_change_cooldown_hours: z.number().int().min(0).max(168) }));
  const cur = await getSecurity();
  const { error } = await admin.from("app_settings").upsert({ key: "security", value: { ...cur, ...b }, updated_at: new Date().toISOString() });
  if (error) throw new HttpError(400, error.message);
  await audit(c.get("uid"), "settings.security_updated", "security", { before: cur, after: b });
  return c.json({ ok: true, settings: { ...cur, ...b } });
});
adminRoutes.get("/admin/settings/security", async (c) => {
  need(c, "super");
  return c.json({ settings: await getSecurity() });
});
adminRoutes.put("/admin/settings/rules", async (c) => {
  need(c, "finance");
  const b = await parseBody(c, z.object({
    min_fund_kobo: z.number().int().min(100).max(100_000_000), min_withdraw_kobo: z.number().int().min(100).max(100_000_000),
    min_transfer_kobo: z.number().int().min(100).max(100_000_000).optional(),
    boost_discount_pct: z.number().int().min(0).max(100),
    withdraw_squad_fee_kobo: z.number().int().min(0).max(10_000_000).optional(),
    withdraw_fee_flat_kobo: z.number().int().min(0).max(10_000_000).optional(),
    withdraw_fee_pct: z.number().min(0).max(20).optional(),
  }));
  const cur = await getRules();
  const nextRules = { ...cur, ...b };
  const { error } = await admin.from("app_settings").upsert({ key: "rules", value: nextRules, updated_at: new Date().toISOString() });
  if (error) throw new HttpError(400, error.message);
  await audit(c.get("uid"), "settings.rules_updated", "rules", { before: cur, after: nextRules });
  return c.json({ ok: true, settings: nextRules });
});

// ----- subscription and boost prices (editable in the admin Settings tab) -----
adminRoutes.put("/admin/settings/prices", async (c) => {
  need(c, "finance");
  const kobo = z.number().int().min(0).max(100_000_000);
  const b = await parseBody(c, z.object({
    vendor_tiers: z.object({ pro: kobo, premium: kobo }).optional(),
    boost_prices: z.object({ "6": kobo, "12": kobo, "24": kobo, "72": kobo }).optional(),
  }));
  const out: Record<string, unknown> = {};
  for (const key of ["vendor_tiers", "boost_prices"] as const) {
    const v = b[key]; if (!v) continue;
    const cur = await getSetting<Record<string, number>>(key);
    const next = key === "vendor_tiers" ? { free: 0, ...cur, ...v } : { ...cur, ...v };
    const { error } = await admin.from("app_settings").upsert({ key, value: next, updated_at: new Date().toISOString() });
    if (error) throw new HttpError(400, error.message);
    await audit(c.get("uid"), "settings." + key + "_updated", key, { before: cur, after: next });
    out[key] = next;
  }
  return c.json({ ok: true, settings: out });
});

// ----- wallet funding fees (editable in the admin Settings tab) -----
adminRoutes.put("/admin/settings/funding_fees", async (c) => {
  need(c, "finance");
  const rule = z.object({
    percent_bps: z.number().int().min(0).max(1000), flat_kobo: z.number().int().min(0).max(500_000), cap_kobo: z.number().int().min(0).max(5_000_000),
  });
  const b = await parseBody(c, z.object({ transfer: rule.optional(), checkout: rule.optional() }));
  const cur = await getFundingFees();
  const next = { ...cur, ...Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)) };
  const { error } = await admin.from("app_settings").upsert({ key: "funding_fees", value: next, updated_at: new Date().toISOString() });
  if (error) throw new HttpError(400, error.message);
  await audit(c.get("uid"), "settings.funding_fees_updated", "funding_fees", { before: cur, after: next });
  return c.json({ ok: true, settings: next });
});

// ----- email: send a sample of any template to the signed-in admin's own address -----
adminRoutes.post("/admin/email/test", async (c) => {
  need(c, "support");
  const b = await parseBody(c, z.object({ template: z.string().min(2).max(40) }));
  const { data: s } = await admin.from("app_settings").select("value").eq("key", "email").maybeSingle();
  if (!s?.value?.templates?.[b.template]) throw new HttpError(400, "Unknown template");
  if (!Deno.env.get("TERMII_API_KEY")) throw new HttpError(400, "TERMII_API_KEY is not set in the Edge Function secrets yet");
  const sample = { amount: money(250000), order_ref: "A1B2C3D4", bank: "Test Bank ******1234", code: "482916", reason: "Sample reason", other_party: "Sample Customer", status: "New message from the other party", fee: money(4500) };
  const { data, error } = await admin.from("email_outbox").insert({ user_id: c.get("uid"), template: b.template, vars: { ...sample, date_time: lagosNow() } }).select("id").single();
  if (error) throw new HttpError(500, error.message);
  const ok = await sendOutboxEmail(Number(data.id));
  const { data: row } = await admin.from("email_outbox").select("status, last_error").eq("id", data.id).single();
  return c.json({ ok, status: row?.status, error: row?.last_error ?? null });
});

// ----- promotions (off until switched on in the admin Settings tab) -----
adminRoutes.put("/admin/settings/promos", async (c) => {
  need(c, "finance");
  const b = await parseBody(c, z.object({
    deposit_bonus: z.object({
      enabled: z.boolean(), min_kobo: z.number().int().min(0).max(100_000_000), bonus_kobo: z.number().int().min(0).max(100_000_000),
    }).optional(),
  }));
  const { data: row } = await admin.from("app_settings").select("value").eq("key", "promos").maybeSingle();
  const cur = (row?.value ?? {}) as any;
  const next = { ...cur, ...Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)) };
  const { error } = await admin.from("app_settings").upsert({ key: "promos", value: next, updated_at: new Date().toISOString() });
  if (error) throw new HttpError(400, error.message);
  await audit(c.get("uid"), "settings.promos_updated", "promos", { before: cur, after: next });
  return c.json({ ok: true, settings: next });
});

// ----- broadcasts (scrolling notice shown to everyone in the app) -----
adminRoutes.get("/admin/broadcasts", async (c) => {
  need(c, "broadcast");
  const { data } = await admin.from("broadcasts").select("*").order("created_at", { ascending: false }).limit(50);
  return c.json({ broadcasts: data ?? [] });
});
adminRoutes.post("/admin/broadcasts", async (c) => {
  need(c, "broadcast");
  const b = await parseBody(c, z.object({
    message: z.string().trim().min(3).max(400),
    audience: z.enum(["all", "buyer", "vendor", "rider", "artisan"]).default("all"),
    hours: z.number().int().min(1).max(168).default(24),
  }));
  const { data, error } = await admin.from("broadcasts").insert({
    message: b.message, audience: b.audience, created_by: c.get("uid"),
    ends_at: new Date(Date.now() + b.hours * 3600_000).toISOString(),
  }).select("id").single();
  if (error) throw new HttpError(400, error.message);
  await audit(c.get("uid"), "broadcast.sent", data.id, { audience: b.audience, hours: b.hours });
  return c.json({ id: data.id }, 201);
});
// Remove finished broadcasts from the list for good (live ones are left alone)
adminRoutes.post("/admin/broadcasts/clear-ended", async (c) => {
  need(c, "broadcast");
  const nowIso = new Date().toISOString();
  const { data } = await admin.from("broadcasts").delete().or(`active.eq.false,ends_at.lt.${nowIso}`).select("id");
  await audit(c.get("uid"), "broadcast.cleared", "all-ended", { removed: (data ?? []).length });
  return c.json({ success: true, removed: (data ?? []).length });
});
adminRoutes.delete("/admin/broadcasts/:id", async (c) => {
  need(c, "broadcast");
  if (c.req.query("remove") === "1") {
    await admin.from("broadcasts").delete().eq("id", c.req.param("id"));
    await audit(c.get("uid"), "broadcast.removed", c.req.param("id"), {});
    return c.json({ success: true });
  }
  await admin.from("broadcasts").update({ active: false }).eq("id", c.req.param("id"));
  await audit(c.get("uid"), "broadcast.stopped", c.req.param("id"), {});
  return c.json({ ok: true });
});

// ----- push notifications (admin) -----
adminRoutes.get("/admin/push/stats", async (c) => {
  need(c, "broadcast");
  const { data } = await admin.from("push_subscriptions").select("user_id");
  const rows = data ?? [];
  return c.json({ devices: rows.length, people: new Set(rows.map((r: any) => r.user_id)).size });
});
// A test to the signed-in admin's own devices, with the real result so problems are visible.
adminRoutes.post("/admin/push/test", async (c) => {
  need(c, "broadcast");
  const rep = await sendPushReport(c.get("uid"), "Ememart test", "Push notifications are working on this device.", { kind: "test" });
  return c.json(rep);
});
adminRoutes.post("/admin/push/send", async (c) => {
  need(c, "broadcast");
  const b = await parseBody(c, z.object({
    title: z.string().trim().min(2).max(60),
    message: z.string().trim().min(3).max(180),
    audience: z.enum(["all", "buyer", "vendor", "rider", "artisan"]).default("all"),
  }));
  const { data: subs } = await admin.from("push_subscriptions").select("user_id");
  let ids = [...new Set((subs ?? []).map((r: any) => r.user_id as string))];
  if (b.audience !== "all" && ids.length) {
    const { data: ps } = await admin.from("profiles").select("id").in("id", ids).eq("role", b.audience);
    ids = (ps ?? []).map((p: any) => p.id as string);
  }
  ids = ids.slice(0, 2000);
  let sent = 0, failed = 0;
  for (let i = 0; i < ids.length; i += 20) {
    const reps = await Promise.all(ids.slice(i, i + 20).map((id) => sendPushReport(id, b.title, b.message, { kind: "announcement" })));
    for (const r of reps) { sent += r.sent; failed += r.failed; }
  }
  await audit(c.get("uid"), "push.sent", "", { audience: b.audience, people: ids.length, sent, failed, title: b.title });
  return c.json({ people: ids.length, sent, failed });
});

// ----- verification -----
adminRoutes.get("/admin/verifications", async (c) => {
  need(c, "verification");
  const status = c.req.query("status") ?? "pending";
  const { data } = await admin.from("verification_requests")
    .select("id, kind, status, document_path, selfie_path, extra_document_path, business_name, created_at, reviewed_at, reject_reason, user_id, profiles(full_name, phone, email, role)")
    .eq("status", status).order("created_at", { ascending: status === "pending" }).limit(100);
  const out = [];
  const uids = [...new Set((data ?? []).map((r: any) => r.user_id))];
  const { data: vas } = uids.length ? await admin.from("virtual_accounts").select("user_id, account_name, account_number").in("user_id", uids) : { data: [] as any[] };
  const vaBy: Record<string, any> = {}; for (const v of vas ?? []) vaBy[v.user_id] = v;
  for (const r of data ?? []) {
    const sign = async (p: string | null) =>
      p ? (await admin.storage.from("kyc-docs").createSignedUrl(p, 600)).data?.signedUrl ?? null : null; // 10 min links
    out.push({
      ...r, bank_name: vaBy[r.user_id]?.account_name ?? null, bank_account: vaBy[r.user_id]?.account_number ?? null, document_url: await sign(r.document_path), selfie_url: await sign(r.selfie_path), extra_url: await sign(r.extra_document_path),
      document_number: await (async () => {
        const { data: full } = await admin.from("verification_requests").select("document_number_encrypted").eq("id", r.id).single();
        return full?.document_number_encrypted ? await decrypt(full.document_number_encrypted) : null;
      })(),
    });
  }
  return c.json({ requests: out });
});

adminRoutes.post("/admin/verifications/:id/review", async (c) => {
  const role = need(c, "verification");
  const b = await parseBody(c, z.object({ approve: z.boolean(), reason: z.string().max(500).optional(), valid_days: z.number().int().min(1).optional() }));
  if (!b.approve && !b.reason?.trim()) throw new HttpError(400, "Write a note telling the person why the ID was rejected");
  const { data: r } = await admin.from("verification_requests").select("*").eq("id", c.req.param("id")).maybeSingle();
  if (!r || r.status !== "pending") throw new HttpError(404, "No pending request");
  const now = new Date().toISOString();
  await admin.from("verification_requests").update({
    status: b.approve ? "approved" : "rejected", reviewer_id: c.get("uid"), reviewed_at: now, reject_reason: b.reason ?? null,
    expires_at: b.approve && b.valid_days ? new Date(Date.now() + b.valid_days * 86400_000).toISOString() : null,
  }).eq("id", r.id);
  const biz = r.kind === "cac";
  if (b.approve) {
    const { error: upErr } = await admin.from("profiles").update(biz ? { business_verified: true, business_verified_at: now, business_edit_left: null, business_name: r.business_name ?? null, display_mode: "business" }
      : { verified: true, verified_kind: r.kind, verified_at: now }).eq("id", r.user_id);
    if (upErr) {
      await admin.from("verification_requests").update({ status: "pending", reviewed_at: null, reviewer_id: null }).eq("id", r.id);
      throw new HttpError(409, /duplicate|unique/i.test(upErr.message) ? "That business name is already used by another account. Reject this one and tell the person." : upErr.message);
    }
  }
  await notify(r.user_id, b.approve ? "verified" : "verification_rejected",
    b.approve ? (biz ? "Your business is verified" : "You are verified") : (biz ? "Business verification not approved" : "Verification not approved"),
    b.approve
      ? (biz ? `Your gold Verified business tick is now live.${b.reason ? " Note from our team: " + b.reason : ""}`
             : `Your blue Verified user tick is now live and your limits are higher.${b.reason ? " Note from our team: " + b.reason : ""}`)
      : `Your ${biz ? "business documents were" : "ID was"} not accepted. Reason: ${b.reason}. You can submit again from your account.`, {});
  await audit(c.get("uid"), b.approve ? "verification.approved" : "verification.rejected", r.id, { role, reason: b.reason });
  return c.json({ ok: true });
});

adminRoutes.post("/admin/users/:id/set-name", async (c) => {
  const role = need(c, "users");
  const b = await parseBody(c, z.object({ full_name: z.string().min(2).max(120), reason: z.string().min(5).max(300) }));
  const { data: old } = await admin.from("profiles").select("full_name").eq("id", c.req.param("id")).maybeSingle();
  if (!old) throw new HttpError(404, "User not found");
  const { error } = await admin.from("profiles").update({ full_name: b.full_name.trim() }).eq("id", c.req.param("id"));
  if (error) throw new HttpError(400, error.message);
  await admin.from("name_changes").insert({ user_id: c.req.param("id"), old_name: old.full_name, new_name: b.full_name.trim(), changed_by: c.get("uid") ?? null, reason: b.reason });
  await audit(c.get("uid"), "admin.set_name", c.req.param("id"), { from: old.full_name, to: b.full_name.trim(), role, reason: b.reason });
  return c.json({ ok: true });
});

adminRoutes.post("/admin/users/:id/business-name", async (c) => {
  need(c, "verification");
  const b = await parseBody(c, z.object({ business_name: z.string().trim().min(2).max(80).optional(), reason: z.string().trim().min(3).max(300) }));
  const id = c.req.param("id");
  const { data: t } = await admin.from("profiles").select("business_verified, business_name, business").eq("id", id).maybeSingle();
  if (!t) throw new HttpError(404, "User not found");
  if (!t.business_verified) throw new HttpError(400, "Give the gold tick first");
  const nm = (b.business_name || String(t.business ?? "")).trim();
  if (nm.length < 2) throw new HttpError(400, "This person has not typed a business name yet");
  const { error } = await admin.from("profiles").update({ business_name: nm, display_mode: "business" }).eq("id", id);
  if (error) throw new HttpError(409, /duplicate|unique/i.test(error.message) ? "That business name is already used by another account" : error.message);
  await audit(c.get("uid"), "verification.business_name_set", id, { from: t.business_name, to: nm, reason: b.reason });
  return c.json({ ok: true, business_name: nm });
});

adminRoutes.post("/admin/users/:id/revoke-verification", async (c) => {
  need(c, "verification");
  const { reason, track } = await parseBody(c, z.object({ reason: z.string().min(3).max(500), track: z.enum(["identity", "business"]).default("identity") }));
  const id = c.req.param("id");
  if (track === "business") {
    await admin.from("profiles").update({ business_verified: false, business_verified_at: null, business_name: null, display_mode: "business" }).eq("id", id);
    await admin.from("verification_requests").update({ status: "revoked" }).eq("user_id", id).eq("status", "approved").eq("kind", "cac");
    // open food posts lose their "leave open" privilege: 8h countdown from now
    await admin.from("posts").update({ retention: "delete_24h", next_reminder_at: null, closes_at: new Date(Date.now() + 8 * 3600_000).toISOString(), expires_at: new Date(Date.now() + 24 * 3600_000).toISOString(), warn4_sent: false, warn6_sent: false })
      .eq("author_id", id).eq("type", "food").eq("retention", "open");
    await notify(id, "verification_revoked", "Business verification removed", reason, {});
    await audit(c.get("uid"), "verification.revoked_business", id, { reason });
    return c.json({ ok: true });
  }
  // removing the blue tick also removes the gold one, because business verification depends on a verified identity
  await admin.from("profiles").update({ verified: false, verified_kind: null, verified_at: null, business_verified: false, business_verified_at: null, business_name: null }).eq("id", id);
  await admin.from("verification_requests").update({ status: "revoked" }).eq("user_id", id).eq("status", "approved");
  // open food posts lose their "leave open" privilege: 8h countdown from now
  await admin.from("posts").update({ retention: "delete_24h", next_reminder_at: null, closes_at: new Date(Date.now() + 8 * 3600_000).toISOString(), expires_at: new Date(Date.now() + 24 * 3600_000).toISOString(), warn4_sent: false, warn6_sent: false })
    .eq("author_id", id).eq("type", "food").eq("retention", "open");
  await notify(id, "verification_revoked", "Verification removed", reason, {});
  await audit(c.get("uid"), "verification.revoked", id, { reason });
  return c.json({ ok: true });
});

// ----- rider / artisan applications -----
adminRoutes.get("/admin/role-applications", async (c) => {
  need(c, "verification");
  const { data } = await admin.from("role_applications").select("*, profiles(full_name, phone)").eq("status", "pending").order("created_at").limit(100);
  return c.json({ applications: data ?? [] });
});
adminRoutes.post("/admin/role-applications/:id/review", async (c) => {
  need(c, "verification");
  const b = await parseBody(c, z.object({ approve: z.boolean(), reason: z.string().max(500).optional() }));
  const { data: a } = await admin.from("role_applications").select("*").eq("id", c.req.param("id")).maybeSingle();
  if (!a || a.status !== "pending") throw new HttpError(404, "No pending application");
  await admin.from("role_applications").update({ status: b.approve ? "approved" : "rejected", reviewer_id: c.get("uid"), reviewed_at: new Date().toISOString(), reject_reason: b.reason ?? null }).eq("id", a.id);
  if (b.approve) {
    // a new role means a new business: the gold tick ends, and the person may rename the business once until it is verified again
    const { data: was } = await admin.from("profiles").select("business_verified").eq("id", a.user_id).maybeSingle();
    await admin.from("profiles").update({ role: a.role, role_changes: 2, ...(was?.business_verified ? { business_verified: false, business_verified_at: null, business_name: null, business_edit_left: 1 } : {}) }).eq("id", a.user_id);
  }
  await notify(a.user_id, "role_application", b.approve ? "Application approved" : "Application declined", b.approve ? `You are now a ${a.role}.` : (b.reason ?? ""), {});
  await audit(c.get("uid"), "role_application.review", a.id, { approve: b.approve });
  return c.json({ ok: true });
});

// ----- disputes -----
adminRoutes.get("/admin/disputes", async (c) => {
  need(c, "disputes");
  const { data } = await admin.from("disputes").select("*, orders(*), dispute_evidence(*)").in("status", ["open", "under_review"]).order("created_at").limit(100);
  const out = [];
  for (const d of data ?? []) {
    const ev = [];
    for (const e of d.dispute_evidence ?? []) {
      ev.push({ ...e, url: (await admin.storage.from("dispute-evidence").createSignedUrl(e.path, 600)).data?.signedUrl ?? null });
    }
    out.push({ ...d, dispute_evidence: ev });
  }
  return c.json({ disputes: out });
});

adminRoutes.post("/admin/disputes/:id/resolve", async (c) => {
  need(c, "disputes");
  const b = await parseBody(c, z.object({ outcome: z.enum(["buyer", "seller", "split"]), note: z.string().min(3).max(2000), refund_kobo: z.number().int().positive().optional() }));
  const { data: d } = await admin.from("disputes").select("*, orders(*)").eq("id", c.req.param("id")).maybeSingle();
  if (!d || !["open", "under_review"].includes(d.status)) throw new HttpError(404, "No open dispute");
  let error: any = null;
  if (b.outcome === "split") {
    if (!b.refund_kobo) throw new HttpError(400, "Enter how much to refund the customer");
    ({ error } = await admin.rpc("resolve_split", { p_order: d.order_id, p_refund: b.refund_kobo }));
  } else {
    const rpc = b.outcome === "buyer" ? "refund_order" : "release_order";
    // release_order only accepts held/delivered, so put the order back before releasing
    if (b.outcome === "seller") await admin.from("orders").update({ status: "delivered" }).eq("id", d.order_id);
    ({ error } = await admin.rpc(rpc, { p_order: d.order_id }));
  }
  if (error) throw new HttpError(500, error.message);
  await admin.from("disputes").update({
    status: b.outcome === "buyer" ? "resolved_buyer" : b.outcome === "seller" ? "resolved_seller" : "resolved_split", resolver_id: c.get("uid"),
    resolution_note: b.note, resolved_at: new Date().toISOString(),
  }).eq("id", d.id);
  for (const u of [d.orders.buyer_id, d.orders.seller_id]) {
    await notify(u, "dispute_resolved", "Dispute resolved", b.outcome === "split" ? `Decision: the money was shared. ${naira(b.refund_kobo ?? 0)} went back to the customer. ${b.note}` : `Decision in favour of the ${b.outcome}. ${b.note}`, { dispute: d.id });
  }
  if (b.outcome !== "split") {
    const winner = b.outcome === "buyer" ? d.orders.buyer_id : d.orders.seller_id, loser = b.outcome === "buyer" ? d.orders.seller_id : d.orders.buyer_id;
    const vars = { order_ref: shortRef(d.order_id), amount: money(Number(d.orders.amount_kobo)) };
    await queueEmail(winner, "dispute_won", vars);
    await queueEmail(loser, "dispute_lost", vars);
  }
  await flushEmails();
  await audit(c.get("uid"), "dispute.resolved", d.id, { outcome: b.outcome });
  return c.json({ ok: true });
});

// ----- users -----
adminRoutes.get("/admin/users", async (c) => {
  const role = need(c, "users");
  const q = (c.req.query("q") ?? "").replace(/[%,()]/g, "").trim();
  const st = c.req.query("status");
  let query = admin.from("profiles").select("id, full_name, phone, email, role, verified, business_verified, status, banned, suspended_reason, limit_overrides, tier, created_at").order("created_at", { ascending: false }).limit(100);
  if (q) query = query.or(`full_name.ilike.%${q}%,phone.ilike.%${q}%,email.ilike.%${q}%`);
  if (st === "suspended") query = query.eq("status", "suspended");
  const { data } = await query;
  const users = (data ?? []) as Array<Record<string, unknown>>;
  if (PERMS.finance.includes(role) && users.length) {
    const ids = users.map((u) => u.id as string);
    const [{ data: ws }, { data: dep }] = await Promise.all([
      admin.from("wallets").select("user_id, balance_kobo").in("user_id", ids),
      admin.from("ledger_entries").select("user_id, amount_kobo").eq("kind", "funding").in("user_id", ids),
    ]);
    const bal = new Map((ws ?? []).map((w: { user_id: string; balance_kobo: number }) => [w.user_id, Number(w.balance_kobo)]));
    const dsum = new Map<string, number>(); const dn = new Map<string, number>();
    for (const e of dep ?? []) { dsum.set(e.user_id, (dsum.get(e.user_id) ?? 0) + Number(e.amount_kobo)); dn.set(e.user_id, (dn.get(e.user_id) ?? 0) + 1); }
    for (const u of users) { u.balance_kobo = bal.get(u.id as string) ?? 0; u.deposited_kobo = dsum.get(u.id as string) ?? 0; u.deposit_count = dn.get(u.id as string) ?? 0; }
  }
  return c.json({ users, can_see_money: PERMS.finance.includes(role) });
});
// change a user's sign-in email (people cannot change it themselves). Super admin only.
adminRoutes.put("/admin/users/:id/email", async (c) => {
  need(c, "super");
  const b = await parseBody(c, z.object({ email: z.string().trim().toLowerCase().email().max(200), reason: z.string().trim().min(3).max(300) }));
  const id = c.req.param("id");
  const { data: before } = await admin.from("profiles").select("email").eq("id", id).maybeSingle();
  if (!before) throw new HttpError(404, "User not found");
  if (before.email?.toLowerCase() === b.email) throw new HttpError(400, "That is already their email");
  const { data: taken } = await admin.from("profiles").select("id").ilike("email", b.email).neq("id", id).maybeSingle();
  if (taken) throw new HttpError(409, "Another account already uses that email");
  const { error } = await admin.auth.admin.updateUserById(id, { email: b.email, email_confirm: true });
  if (error) throw new HttpError(400, error.message);
  const { error: e2 } = await admin.from("profiles").update({ email: b.email }).eq("id", id);
  if (e2) throw new HttpError(500, "Sign-in email changed but the profile copy failed: " + e2.message);
  await notify(id, "account_status", "Email changed", "Your Ememart sign-in email was changed by our support team. Use the new email to sign in.", {});
  await audit(c.get("uid"), "user.email_changed", id, { from: before.email, to: b.email, reason: b.reason });
  return c.json({ ok: true, email: b.email });
});
adminRoutes.post("/admin/users/:id/status", async (c) => {
  need(c, "users");
  // suspend = the person can still open the app and see the reason, but cannot trade or move money. ban = they cannot sign in at all.
  const b = await parseBody(c, z.object({ action: z.enum(["suspend", "ban", "restore"]), reason: z.string().max(500).optional() }));
  const target = c.req.param("id");
  if (b.action !== "restore") {
    if (target === c.get("uid")) throw new HttpError(400, "You cannot suspend or ban yourself");
    const { data: isAdmin } = await admin.from("admin_users").select("user_id").eq("user_id", target).maybeSingle();
    if (isAdmin) throw new HttpError(400, "Remove their admin role first");
    if (!b.reason?.trim()) throw new HttpError(400, "Write the reason. The user will see it.");
  }
  const bad = b.action !== "restore";
  await admin.from("profiles").update({ status: bad ? "suspended" : "active", banned: b.action === "ban", suspended_reason: bad ? b.reason ?? null : null }).eq("id", target);
  await admin.auth.admin.updateUserById(target, { ban_duration: b.action === "ban" ? "876000h" : "none" }).catch(() => {});
  await notify(target, "account_status", b.action === "ban" ? "Account banned" : b.action === "suspend" ? "Account suspended" : "Account restored",
    bad ? `Reason: ${b.reason}` : "You can use Ememart again.", {});
  await audit(c.get("uid"), `user.${b.action}`, target, { reason: b.reason });
  return c.json({ ok: true });
});

// give a blue (identity) or gold (business) tick directly, without waiting for the person to send documents
adminRoutes.post("/admin/users/:id/verify", async (c) => {
  need(c, "verification");
  const b = await parseBody(c, z.object({ track: z.enum(["identity", "business"]), reason: z.string().trim().min(3).max(300), business_name: z.string().trim().min(2).max(80).optional() }));
  const id = c.req.param("id");
  const { data: t } = await admin.from("profiles").select("id, role, verified, business_verified, business").eq("id", id).maybeSingle();
  if (!t) throw new HttpError(404, "User not found");
  const now = new Date().toISOString();
  if (b.track === "business") {
    if (!["vendor", "rider", "artisan"].includes(String(t.role))) throw new HttpError(400, "The gold tick is only for kitchens, riders and artisans");
    // you are vouching for them, so the blue tick comes with it if they do not have it yet
    // the name the person typed in their own profile becomes the public business name (unless you type another)
    const bname = (b.business_name || String(t.business ?? "")).trim();
    const extra = { business_edit_left: null, ...(bname.length >= 2 ? { business_name: bname, display_mode: "business" } : {}) };
    const { error: gErr } = await admin.from("profiles").update(t.verified ? { business_verified: true, business_verified_at: now, ...extra }
      : { business_verified: true, business_verified_at: now, verified: true, verified_kind: "admin", verified_at: now, ...extra }).eq("id", id);
    if (gErr) throw new HttpError(409, /duplicate|unique/i.test(gErr.message) ? "That business name is already used by another account" : gErr.message);
  } else {
    await admin.from("profiles").update({ verified: true, verified_kind: "admin", verified_at: now }).eq("id", id);
  }
  await notify(id, "verified", b.track === "business" ? "Your business is verified" : "You are verified",
    b.track === "business" ? "Your gold Verified business tick is now live." : "Your blue Verified user tick is now live and your limits are higher.", {});
  await audit(c.get("uid"), b.track === "business" ? "verification.admin_granted_business" : "verification.admin_granted_identity", id, { reason: b.reason });
  return c.json({ ok: true, business_name: (extra as any).business_name ?? null });
});

// per-account limits. Anything left empty follows the normal limits for that person's tier.
adminRoutes.get("/admin/users/:id/limits", async (c) => {
  need(c, "finance");
  const { data: p } = await admin.from("profiles").select("id, full_name, verified, limit_overrides").eq("id", c.req.param("id")).maybeSingle();
  if (!p) throw new HttpError(404, "User not found");
  const base = (await getSetting("wallet_limits"))[tierOf(p.verified)] ?? {};
  return c.json({ name: p.full_name, tier: tierOf(p.verified), defaults: base, overrides: p.limit_overrides ?? {}, effective: await limitsFor(p) });
});
adminRoutes.put("/admin/users/:id/limits", async (c) => {
  need(c, "finance");
  const kobo = z.number().int().min(0).max(100_000_000_000).nullable().optional();
  const b = await parseBody(c, z.object({ max_balance: kobo, daily_funding: kobo, daily_withdrawal: kobo, daily_spend: kobo, reason: z.string().trim().min(3).max(300) }));
  const id = c.req.param("id");
  const { data: p } = await admin.from("profiles").select("limit_overrides").eq("id", id).maybeSingle();
  if (!p) throw new HttpError(404, "User not found");
  const next: Record<string, number> = { ...(p.limit_overrides ?? {}) };
  for (const k of ["max_balance", "daily_funding", "daily_withdrawal", "daily_spend"] as const) {
    if (b[k] === null) delete next[k]; else if (b[k] !== undefined) next[k] = b[k] as number;
  }
  const { error } = await admin.from("profiles").update({ limit_overrides: Object.keys(next).length ? next : null }).eq("id", id);
  if (error) throw new HttpError(400, error.message);
  await audit(c.get("uid"), "user.limits_changed", id, { before: p.limit_overrides, after: next, reason: b.reason });
  return c.json({ ok: true, overrides: next });
});

// ----- finance -----
adminRoutes.get("/admin/finance/summary", async (c) => {
  need(c, "finance");
  const [{ data: wallets }, { count: pendingWd }, { count: openDisputes }] = await Promise.all([
    admin.from("wallets").select("user_id, balance_kobo"),
    admin.from("withdrawals").select("id", { count: "exact", head: true }).eq("status", "pending"),
    admin.from("disputes").select("id", { count: "exact", head: true }).in("status", ["open", "under_review"]),
  ]);
  const sum = (f: (w: any) => boolean) => (wallets ?? []).filter(f).reduce((s: number, w: any) => s + Number(w.balance_kobo), 0);
  return c.json({
    user_balances_kobo: sum((w) => !w.user_id.startsWith("00000000-0000-0000-0000-00000000000")),
    escrow_held_kobo: sum((w) => w.user_id === "00000000-0000-0000-0000-000000000002"),
    platform_fees_kobo: sum((w) => w.user_id === "00000000-0000-0000-0000-000000000001"),
    pending_withdrawals: pendingWd ?? 0, open_disputes: openDisputes ?? 0,
  });
});
adminRoutes.get("/admin/finance/withdrawals", async (c) => {
  need(c, "finance");
  const st = c.req.query("status");
  let q = admin.from("withdrawals").select("*").order("created_at", { ascending: false }).limit(200);
  if (st && ["pending", "success", "failed"].includes(st)) q = q.eq("status", st);
  const { data } = await q;
  const ids = [...new Set((data ?? []).map((w: { user_id: string }) => w.user_id))];
  const { data: ps } = ids.length ? await admin.from("profiles").select("id, full_name, email, phone").in("id", ids) : { data: [] };
  const pm = new Map((ps ?? []).map((p: { id: string }) => [p.id, p]));
  return c.json({ withdrawals: (data ?? []).map((w: { user_id: string }) => ({ ...w, user: pm.get(w.user_id) ?? null })) });
});

// every wallet movement, newest first. Filters: kind, q (name, email or phone), from, to (dates), offset
adminRoutes.get("/admin/finance/transactions", async (c) => {
  need(c, "finance");
  const kind = c.req.query("kind"), from = c.req.query("from"), to = c.req.query("to");
  const q = (c.req.query("q") ?? "").replace(/[%,()]/g, "").trim();
  const offset = Math.max(0, parseInt(c.req.query("offset") ?? "0", 10) || 0);
  let ids: string[] | null = null;
  if (q) {
    const { data: m } = await admin.from("profiles").select("id").or(`full_name.ilike.%${q}%,phone.ilike.%${q}%,email.ilike.%${q}%`).limit(50);
    ids = (m ?? []).map((x: { id: string }) => x.id);
    if (!ids.length) return c.json({ transactions: [], more: false });
  }
  let query = admin.from("ledger_entries").select("id, user_id, amount_kobo, balance_after, kind, ref, meta, created_at").order("id", { ascending: false }).range(offset, offset + 100);
  if (kind) query = query.eq("kind", kind);
  if (ids) query = query.in("user_id", ids);
  if (from) query = query.gte("created_at", from);
  if (to) query = query.lt("created_at", new Date(new Date(to).getTime() + 86400_000).toISOString());
  const { data } = await query;
  const rows = (data ?? []) as Array<{ user_id: string }>;
  const uids = [...new Set(rows.map((r) => r.user_id))];
  const { data: ps } = uids.length ? await admin.from("profiles").select("id, full_name, email, phone").in("id", uids) : { data: [] };
  const pm = new Map((ps ?? []).map((p: { id: string }) => [p.id, p]));
  const out = rows.slice(0, 100).map((r) => ({ ...r, user: pm.get(r.user_id) ?? null }));
  return c.json({ transactions: out, more: rows.length > 100 });
});

// who has money: every wallet, biggest first, with what each person has deposited in total
adminRoutes.get("/admin/finance/wallets", async (c) => {
  need(c, "finance");
  const q = (c.req.query("q") ?? "").replace(/[%,()]/g, "").trim();
  let pq = admin.from("profiles").select("id, full_name, email, phone, role, status, created_at").limit(500);
  if (q) pq = pq.or(`full_name.ilike.%${q}%,phone.ilike.%${q}%,email.ilike.%${q}%`);
  const { data: ps } = await pq;
  const ids = (ps ?? []).map((p: { id: string }) => p.id);
  if (!ids.length) return c.json({ wallets: [] });
  const [{ data: ws }, { data: dep }, { data: wd }] = await Promise.all([
    admin.from("wallets").select("user_id, balance_kobo").in("user_id", ids),
    admin.from("ledger_entries").select("user_id, amount_kobo").eq("kind", "funding").in("user_id", ids),
    admin.from("withdrawals").select("user_id, amount_kobo, status").in("user_id", ids),
  ]);
  const bal = new Map((ws ?? []).map((w: { user_id: string; balance_kobo: number }) => [w.user_id, Number(w.balance_kobo)]));
  const dsum = new Map<string, number>(), wsum = new Map<string, number>();
  for (const e of dep ?? []) dsum.set(e.user_id, (dsum.get(e.user_id) ?? 0) + Number(e.amount_kobo));
  for (const w of wd ?? []) if (w.status === "success") wsum.set(w.user_id, (wsum.get(w.user_id) ?? 0) + Number(w.amount_kobo));
  const rows = (ps ?? []).map((p: { id: string }) => ({ ...p, balance_kobo: bal.get(p.id) ?? 0, deposited_kobo: dsum.get(p.id) ?? 0, withdrawn_kobo: wsum.get(p.id) ?? 0 }));
  rows.sort((a: { balance_kobo: number }, b: { balance_kobo: number }) => b.balance_kobo - a.balance_kobo);
  return c.json({ wallets: rows.slice(0, 300) });
});

// numbers for the dashboard home page
adminRoutes.get("/admin/overview", async (c) => {
  const role = need(c, "users");
  const day = new Date(); day.setHours(0, 0, 0, 0); const since = day.toISOString();
  const cnt = async (t: string, f: (q: any) => any) => (await f(admin.from(t).select("id", { count: "exact", head: true }))).count ?? 0;
  const [users, newToday, banned, pendingVerif, pendingRoles, openDisputes, ordersToday, failedWd, pendingWd] = await Promise.all([
    cnt("profiles", (q) => q), cnt("profiles", (q) => q.gte("created_at", since)), cnt("profiles", (q) => q.eq("status", "suspended")),
    cnt("verification_requests", (q) => q.eq("status", "pending")), cnt("role_applications", (q) => q.eq("status", "pending")),
    cnt("disputes", (q) => q.in("status", ["open", "under_review"])), cnt("orders", (q) => q.gte("created_at", since)),
    cnt("withdrawals", (q) => q.eq("status", "failed")), cnt("withdrawals", (q) => q.eq("status", "pending")),
  ]);
  const out: Record<string, unknown> = { users, new_today: newToday, banned, pending_verifications: pendingVerif, pending_role_requests: pendingRoles, open_disputes: openDisputes, orders_today: ordersToday, failed_withdrawals: failedWd, pending_withdrawals: pendingWd };
  if (PERMS.finance.includes(role)) {
    const { data: dep } = await admin.from("ledger_entries").select("amount_kobo").eq("kind", "funding").gte("created_at", since);
    out.deposits_today_kobo = (dep ?? []).reduce((a: number, r: { amount_kobo: number }) => a + Number(r.amount_kobo), 0);
    out.deposits_today_count = (dep ?? []).length;
  }
  return c.json(out);
});

// ----- admin team (super admin only) -----
adminRoutes.post("/admin/team", async (c) => {
  need(c, "super");
  const b = await parseBody(c, z.object({ user_id: z.string().uuid(), role: z.enum(["super_admin", "verification_reviewer", "support", "finance"]).nullable() }));
  if (b.role) await admin.from("admin_users").upsert({ user_id: b.user_id, role: b.role });
  else await admin.from("admin_users").delete().eq("user_id", b.user_id);
  await audit(c.get("uid"), "admin.team", b.user_id, { role: b.role });
  return c.json({ ok: true });
});
adminRoutes.get("/admin/audit", async (c) => {
  need(c, "super");
  const { data } = await admin.from("audit_log").select("*").order("id", { ascending: false }).limit(200);
  return c.json({ entries: data ?? [] });
});

// supabase/functions/api/partners.ts
// Ratings (one per completed order), partner rating stats, rider delivery jobs, my disputes, push subscriptions.

export const partners = newRouter();

// ---------- ratings ----------
// Only the customer of a delivered/released order can rate, once per order, never themselves.
partners.post("/orders/:id/review", async (c) => {
  const uid = c.get("uid");
  const b = await parseBody(c, z.object({ stars: z.number().int().min(1).max(5), comment: z.string().trim().min(3, "Please write a short comment").max(500) }));
  const { data: o } = await admin.from("orders").select("id, buyer_id, seller_id, post_id, status").eq("id", c.req.param("id")).maybeSingle();
  if (!o || o.buyer_id !== uid) throw new HttpError(404, "Order not found");
  if (!["delivered", "released"].includes(o.status)) throw new HttpError(400, "You can rate after the order is delivered");
  if (o.seller_id === uid) throw new HttpError(400, "You cannot rate yourself");
  const { error } = await admin.from("reviews").insert({
    order_id: o.id, partner_id: o.seller_id, customer_id: uid, post_id: o.post_id, stars: b.stars, comment: b.comment || null,
  });
  if (error) throw new HttpError(400, error.code === "23505" ? "This order has already been rated" : error.message);
  await notify(o.seller_id, "new_rating", "New rating", `You received a ${b.stars}-star rating.`, { order: o.id });
  return c.json({ ok: true }, 201);
});

// Orders I can still rate (delivered/released and not yet rated), for the reminder
partners.get("/reviews/pending", async (c) => {
  const uid = c.get("uid");
  const { data: os } = await admin.from("orders").select("id, seller_id, post_id, item_snapshot").eq("buyer_id", uid).in("status", ["delivered", "released"]).limit(50);
  const ids = (os ?? []).map((o: any) => o.id);
  const { data: done } = ids.length ? await admin.from("reviews").select("order_id").in("order_id", ids) : { data: [] };
  const rated = new Set((done ?? []).map((r: any) => r.order_id));
  return c.json({ pending: (os ?? []).filter((o: any) => !rated.has(o.id)) });
});

// Everyone's true rating (average, count, 5..1 breakdown, completed orders)
partners.get("/partners/stats", async (c) => {
  const { data } = await admin.from("partner_stats").select("*");
  const stats: Record<string, unknown> = {};
  for (const r of data ?? []) {
    stats[r.partner_id] = { avg: Number(r.avg_stars), count: r.ratings, orders: r.completed_orders, dist: [0, r.s1, r.s2, r.s3, r.s4, r.s5] };
  }
  return c.json({ stats });
});

partners.get("/partners/:id/reviews", async (c) => {
  const { data } = await admin.from("reviews").select("id, stars, comment, reply, reply_at, created_at, customer_id, post_id").eq("partner_id", c.req.param("id")).order("created_at", { ascending: false }).limit(50);
  const ids = [...new Set((data ?? []).map((r: any) => r.customer_id))];
  const { data: profs } = ids.length ? await admin.from("public_profiles").select("id, full_name").in("id", ids) : { data: [] };
  const name = new Map((profs ?? []).map((p: any) => [p.id, p.full_name]));
  return c.json({ reviews: (data ?? []).map((r: any) => ({ ...r, customer_name: name.get(r.customer_id) ?? "Customer" })) });
});

// ---------- my disputes ----------
partners.get("/disputes", async (c) => {
  const uid = c.get("uid");
  const { data: os } = await admin.from("orders").select("id").or(`buyer_id.eq.${uid},seller_id.eq.${uid}`);
  const ids = (os ?? []).map((o: any) => o.id);
  if (!ids.length) return c.json({ disputes: [] });
  const { data } = await admin.from("disputes").select("*, dispute_evidence(id, path, note, created_at), dispute_messages(id, user_id, body, created_at), orders(item_snapshot, amount_kobo, buyer_id, seller_id, status)").in("order_id", ids).order("created_at", { ascending: false });
  const out: any[] = [];
  for (const d of data ?? []) {
    const ev: any[] = [];
    for (const e of (d as any).dispute_evidence ?? []) ev.push({ ...e, url: (await admin.storage.from("dispute-evidence").createSignedUrl(e.path, 3600)).data?.signedUrl ?? null });
    out.push({ ...d, dispute_evidence: ev });
  }
  return c.json({ disputes: out });
});


// ---------- dispute thread: messages, evidence links, withdraw ----------
async function myDispute(id: string, uid: string) {
  const { data: d } = await admin.from("disputes").select("*").eq("id", id).maybeSingle();
  if (!d) throw new HttpError(404, "Dispute not found");
  const { data: o } = await admin.from("orders").select("id, buyer_id, seller_id, status").eq("id", d.order_id).maybeSingle();
  if (!o || (o.buyer_id !== uid && o.seller_id !== uid)) throw new HttpError(404, "Dispute not found");
  return { d, o };
}
partners.post("/disputes/:id/messages", async (c) => {
  const uid = c.get("uid");
  const b = await parseBody(c, z.object({ body: z.string().trim().min(1).max(2000) }));
  const { d, o } = await myDispute(c.req.param("id"), uid);
  if (!["open", "under_review"].includes(d.status)) throw new HttpError(400, "This dispute is closed");
  await admin.from("dispute_messages").insert({ dispute_id: d.id, user_id: uid, body: b.body });
  const msgTo = uid === o.buyer_id ? o.seller_id : o.buyer_id;
  await notify(msgTo, "dispute_message", "New message on a dispute", b.body.slice(0, 120), { dispute: d.id, order: o.id });
  const { data: recent } = await admin.from("email_outbox").select("id").eq("user_id", msgTo).eq("template", "dispute_update")
    .gte("created_at", new Date(Date.now() - 30 * 60_000).toISOString()).limit(1);
  if (!recent?.length) await queueEmail(msgTo, "dispute_update", { order_ref: shortRef(o.id), amount: money(Number(o.amount_kobo)), status: "New message from the other party" });
  return c.json({ ok: true }, 201);
});
partners.post("/disputes/:id/withdraw", async (c) => {
  const uid = c.get("uid");
  const { d, o } = await myDispute(c.req.param("id"), uid);
  if (d.opened_by !== uid) throw new HttpError(403, "Only the person who opened the dispute can withdraw it");
  if (d.status !== "open") throw new HttpError(400, "Support is already reviewing this dispute");
  const hours = await releaseHoursFor(o);
  await admin.from("disputes").update({ status: "closed", resolution_note: "Withdrawn by the customer", resolved_at: new Date().toISOString() }).eq("id", d.id);
  await admin.from("orders").update({ status: "delivered", auto_release_at: new Date(Date.now() + hours * 3600_000).toISOString() }).eq("id", o.id);
  await notify(uid === o.buyer_id ? o.seller_id : o.buyer_id, "dispute_withdrawn", "Dispute withdrawn", "The dispute was withdrawn. The order continues as normal.", { dispute: d.id, order: o.id });
  await audit(uid, "dispute.withdrawn", d.id);
  return c.json({ ok: true });
});

// ---------- Partner replies to a review ----------
partners.post("/reviews/:id/reply", async (c) => {
  const uid = c.get("uid");
  const b = await parseBody(c, z.object({ reply: z.string().trim().min(2).max(500) }));
  const { data: r } = await admin.from("reviews").select("id, partner_id, customer_id, reply").eq("id", c.req.param("id")).maybeSingle();
  if (!r || r.partner_id !== uid) throw new HttpError(404, "Review not found");
  if (r.reply) throw new HttpError(400, "You already replied to this review");
  await admin.from("reviews").update({ reply: b.reply, reply_at: new Date().toISOString() }).eq("id", r.id);
  await notify(r.customer_id, "review_reply", "A Partner replied to your review", b.reply.slice(0, 120), { review: r.id });
  return c.json({ ok: true });
});

// ---------- rider delivery ----------
async function riderBps(): Promise<number> {
  const { data } = await admin.from("app_settings").select("value").eq("key", "escrow").maybeSingle();
  return Number(data?.value?.rider_fee_bps ?? 1000);
}
function needRider(c: any) {
  if (c.get("profile").role !== "rider") throw new HttpError(403, "Only riders can do this");
}
// Paid orders with a delivery address and no rider yet
async function needRiderOnline(c: any) {
  needRider(c);
  const { data } = await admin.from("profiles").select("rider_online").eq("id", c.get("uid")).maybeSingle();
  if (!data?.rider_online) throw new HttpError(403, "Go online to see and accept delivery jobs");
}
partners.get("/rider/jobs", async (c) => {
  await needRiderOnline(c);
  const uid = c.get("uid");
  const { data: raw } = await admin.from("orders").select("id, item_snapshot, delivery_address, delivery_fee_kobo, note, created_at, seller_id, buyer_id")
    .eq("status", "held").is("rider_id", null).not("delivery_address", "is", null).gt("delivery_fee_kobo", 0).neq("seller_id", uid).neq("buyer_id", uid).order("created_at", { ascending: false }).limit(100);
  // only jobs in the rider's own state, nearest local area first
  const { data: me } = await admin.from("profiles").select("state, lga").eq("id", uid).maybeSingle();
  const sellerIds = Array.from(new Set((raw ?? []).map((j: any) => j.seller_id)));
  const { data: sp } = sellerIds.length ? await admin.from("profiles").select("id, state, lga").in("id", sellerIds) : { data: [] };
  const where = new Map((sp ?? []).map((s: any) => [s.id, s]));
  const data = (raw ?? []).filter((j: any) => !me?.state || where.get(j.seller_id)?.state === me.state)
    .sort((a: any, b: any) => Number(where.get(b.seller_id)?.lga === me?.lga) - Number(where.get(a.seller_id)?.lga === me?.lga)).slice(0, 50);
  const bps = await riderBps();
  return c.json({ fee_bps: bps, jobs: (data ?? []).map((j: any) => ({ ...j, earn_kobo: j.delivery_fee_kobo - Math.floor(j.delivery_fee_kobo * bps / 10000) })) });
});
partners.get("/rider/online", async (c) => {
  needRider(c);
  const { data } = await admin.from("profiles").select("rider_online").eq("id", c.get("uid")).maybeSingle();
  return c.json({ online: !!data?.rider_online });
});
partners.post("/rider/online", async (c) => {
  needRider(c);
  const b = await parseBody(c, z.object({ online: z.boolean() }));
  await admin.from("profiles").update({ rider_online: b.online }).eq("id", c.get("uid"));
  return c.json({ online: b.online });
});
partners.get("/rider/mine", async (c) => {
  needRider(c);
  const { data } = await admin.from("orders").select("id, item_snapshot, delivery_address, delivery_fee_kobo, delivery_status, rider_accepted_at, rider_delivered_at, buyer_id, seller_id, status")
    .eq("rider_id", c.get("uid")).order("rider_accepted_at", { ascending: false }).limit(100);
  const bps = await riderBps();
  return c.json({ fee_bps: bps, jobs: (data ?? []).map((j: any) => ({ ...j, earn_kobo: j.delivery_fee_kobo - Math.floor(j.delivery_fee_kobo * bps / 10000) })) });
});
// Rider earnings: paid when the customer confirms (or auto-release), net of EMEMART's rider fee
partners.get("/rider/earnings", async (c) => {
  needRider(c);
  const { data } = await admin.from("ledger_entries").select("amount_kobo, created_at, meta").eq("user_id", c.get("uid")).eq("kind", "escrow_release").order("created_at", { ascending: false }).limit(500);
  const rows = (data ?? []).filter((r: any) => r.meta?.role === "rider");
  const day = new Date(); day.setHours(0, 0, 0, 0);
  const week = Date.now() - 7 * 86400_000;
  const sum = (f: (r: any) => boolean) => rows.filter(f).reduce((s: number, r: any) => s + Number(r.amount_kobo), 0);
  const { count: pending } = await admin.from("orders").select("id", { count: "exact", head: true }).eq("rider_id", c.get("uid")).eq("delivery_status", "delivered").neq("status", "released");
  return c.json({
    today_kobo: sum((r) => new Date(r.created_at) >= day), week_kobo: sum((r) => new Date(r.created_at).getTime() >= week),
    total_kobo: sum(() => true), paid_count: rows.length, awaiting_confirmation: pending ?? 0,
  });
});
// Rider changes their mind before pickup: the job goes back to the pool
partners.post("/rider/jobs/:id/drop", async (c) => {
  needRider(c);
  const { data } = await admin.from("orders").update({ rider_id: null, delivery_status: null, rider_accepted_at: null })
    .eq("id", c.req.param("id")).eq("rider_id", c.get("uid")).eq("delivery_status", "accepted").select("id").maybeSingle();
  if (!data) throw new HttpError(400, "You can only drop a job before pickup");
  return c.json({ ok: true });
});
partners.post("/rider/jobs/:id/accept", async (c) => {
  await needRiderOnline(c);
  { const { data: j } = await admin.from("orders").select("buyer_id, seller_id").eq("id", c.req.param("id")).maybeSingle();
    if (j && (j.buyer_id === c.get("uid") || j.seller_id === c.get("uid"))) throw new HttpError(400, "You cannot deliver your own order"); }
  // The "rider_id is null" condition makes this safe when two riders tap at the same time.
  const { data, error } = await admin.from("orders").update({ rider_id: c.get("uid"), delivery_status: "accepted", rider_accepted_at: new Date().toISOString() })
    .eq("id", c.req.param("id")).eq("status", "held").is("rider_id", null).select("id, buyer_id, seller_id").maybeSingle();
  if (error) throw new HttpError(400, error.message);
  if (!data) throw new HttpError(409, "Another rider already took this job");
  await notify(data.buyer_id, "rider_assigned", "Rider on the way", "A rider accepted your delivery.", { order: data.id });
  await notify(data.seller_id, "rider_assigned", "Rider assigned", "A rider will pick up the order.", { order: data.id });
  return c.json({ ok: true });
});
partners.post("/rider/jobs/:id/status", async (c) => {
  needRider(c);
  const b = await parseBody(c, z.object({ status: z.enum(["picked_up", "on_the_way", "delivered"]) }));
  const { data: o } = await admin.from("orders").select("id, buyer_id, seller_id, rider_id, status, delivery_status").eq("id", c.req.param("id")).maybeSingle();
  if (!o || o.rider_id !== c.get("uid")) throw new HttpError(404, "Job not found");
  if (o.status !== "held") throw new HttpError(400, "This order is already closed");
  { const steps = ["accepted", "picked_up", "on_the_way", "delivered"]; const cur = steps.indexOf(String(o.delivery_status ?? "accepted")), nxt = steps.indexOf(b.status);
    if (nxt <= cur) throw new HttpError(400, "That step is already done");
    if (nxt > cur + 1) throw new HttpError(400, "Please follow the steps in order"); }
  const patch: Record<string, unknown> = { delivery_status: b.status };
  if (b.status === "delivered") patch.rider_delivered_at = new Date().toISOString();
  await admin.from("orders").update(patch).eq("id", o.id);
  const text = { picked_up: "Your order was picked up.", on_the_way: "Your rider is on the way.", delivered: "The rider marked your order as delivered. Please confirm in the app." }[b.status];
  const riderCode = b.status === "on_the_way" ? await ensureDeliveryCode(o.id) : "";
  const body = b.status === "on_the_way" ? deliveryCodeText(riderCode, "rider") : text;
  if (riderCode) await queueEmail(o.buyer_id, "delivery_code", { code: riderCode, order_ref: shortRef(o.id) });
  await notify(o.buyer_id, "delivery_" + b.status, "Delivery update", body, { order: o.id });
  await audit(c.get("uid"), "rider." + b.status, o.id);
  return c.json({ ok: true });
});


// ---------- dishes and ingredients that vendors add (public straight away, no approval) ----------
function cleanFoodName(s: string): string {
  const x = s.replace(/[^A-Za-z0-9 ()'&\/.\-]/g, " ").replace(/\s+/g, " ").trim().slice(0, 40);
  return x.split(" ").map((w) => ((w === w.toLowerCase() || w === w.toUpperCase()) && /^[A-Za-z]/.test(w)) ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : w).join(" ");
}
partners.get("/catalog/custom", async (c) => {
  const { data } = await admin.from("food_custom").select("kind, name, cuisine, category, ingredients").order("uses", { ascending: false }).limit(5000);
  const rows = data ?? [];
  return c.json({
    ingredients: rows.filter((r: any) => r.kind === "ingredient").map((r: any) => ({ name: r.name })),
    places: rows.filter((r: any) => r.kind === "place").map((r: any) => ({ name: r.name })),
    dishes: rows.filter((r: any) => r.kind === "dish").map((r: any) => ({ name: r.name, cuisine: r.cuisine, category: r.category, ingredients: r.ingredients })),
  });
});
partners.post("/catalog/custom", async (c) => {
  const uid = c.get("uid");
  const b = await parseBody(c, z.object({
    kind: z.enum(["ingredient", "dish", "place"]), name: z.string().min(2).max(60),
    cuisine: z.enum(["A", "W", "S", "O"]).optional(), category: z.string().max(20).optional(),
    ingredients: z.array(z.string().max(60)).max(40).optional(),
  }));
  const name = cleanFoodName(b.name);
  if (!/^[A-Za-z][A-Za-z0-9 ()'&\/.\-]{1,39}$/.test(name)) throw new HttpError(400, "Use letters and numbers for the name");
  const nameKey = name.toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (nameKey.length < 2) throw new HttpError(400, "That name is too short");
  const { data: have } = await admin.from("food_custom").select("id, uses").eq("kind", b.kind).eq("name_key", nameKey).maybeSingle();
  if (have) { await admin.from("food_custom").update({ uses: (have.uses ?? 1) + 1 }).eq("id", have.id); return c.json({ ok: true, existing: true }); }
  const since = new Date(Date.now() - 24 * 3600_000).toISOString();
  const { count } = await admin.from("food_custom").select("id", { count: "exact", head: true }).eq("created_by", uid).gte("created_at", since);
  if ((count ?? 0) >= 40) throw new HttpError(429, "You have added a lot today. Try again tomorrow.");
  const ing = b.kind === "dish" ? Array.from(new Set((b.ingredients ?? []).map(cleanFoodName).filter((x) => x.length >= 2))).slice(0, 30) : [];
  const { error } = await admin.from("food_custom").insert({ kind: b.kind, name, name_key: nameKey, cuisine: b.cuisine ?? null, category: b.category ?? null, ingredients: ing, created_by: uid });
  if (error && !String(error.message).includes("duplicate")) throw new HttpError(400, error.message);
  return c.json({ ok: true });
});

// ---------- taxi: passenger offers a price, drivers accept or counter ----------
const TAXI_VEHICLES = ["bike", "tricycle", "car"] as const;
const RIDE_OPEN_HOURS = 1;     // an unanswered request closes by itself
const RIDE_AUTO_RELEASE_HOURS = 6; // wallet fare is released if the passenger forgets to confirm
async function taxiDue() {
  const cut = new Date(Date.now() - RIDE_OPEN_HOURS * 3600_000).toISOString();
  await admin.from("taxi_rides").update({ status: "cancelled", cancel_reason: "No driver answered in time" }).eq("status", "open").lt("created_at", cut);
  const rel = new Date(Date.now() - RIDE_AUTO_RELEASE_HOURS * 3600_000).toISOString();
  const { data } = await admin.from("taxi_rides").select("id").eq("status", "completed").eq("pay_method", "wallet").eq("paid_out", false).lt("completed_at", rel).limit(20);
  for (const r of data ?? []) await taxiPayout(r.id).catch(() => {});
}
async function taxiPayout(rideId: string) {
  const { data: ride } = await admin.from("taxi_rides").select("*").eq("id", rideId).maybeSingle();
  if (!ride || ride.paid_out || ride.pay_method !== "wallet" || ride.status !== "completed" || !ride.driver_id) return;
  const { data: claimed } = await admin.from("taxi_rides").update({ paid_out: true }).eq("id", rideId).eq("paid_out", false).select("id").maybeSingle();
  if (!claimed) return;   // someone else paid it already
  const fee = Math.floor(ride.agreed_kobo * (await riderBps()) / 10000);
  await admin.rpc("ledger_post", { p_user: ride.driver_id, p_amount: ride.agreed_kobo - fee, p_kind: "adjustment", p_ref: ride.id, p_idem: `taxipay:${ride.id}`, p_meta: { reason: "taxi_fare", role: "rider" } });
  if (fee > 0) await admin.rpc("ledger_post", { p_user: PLATFORM_WALLET, p_amount: fee, p_kind: "adjustment", p_ref: ride.id, p_idem: `taxifee:${ride.id}`, p_meta: { reason: "taxi_fee" } });
  await notify(ride.driver_id, "taxi_paid", "Taxi fare paid", "Your fare was added to your wallet.", { ride: ride.id });
}
async function taxiRefund(ride: any, why: string) {
  if (ride.pay_method !== "wallet" || !ride.held) return;
  const { data: claimed } = await admin.from("taxi_rides").update({ held: false }).eq("id", ride.id).eq("held", true).select("id").maybeSingle();
  if (!claimed) return;
  await admin.rpc("ledger_post", { p_user: ride.passenger_id, p_amount: ride.agreed_kobo, p_kind: "adjustment", p_ref: ride.id, p_idem: `taxirefund:${ride.id}`, p_meta: { reason: "taxi_refund", why } });
}
function needTaxiDriver(c: any) { if (c.get("profile").role !== "rider") throw new HttpError(403, "Only riders can drive taxi trips"); }
const rideCols = "id, passenger_id, driver_id, pickup, destination, vehicle, offer_kobo, agreed_kobo, pay_method, status, note, created_at, accepted_at, completed_at, paid_out, state";

partners.get("/taxi/mode", async (c) => {
  needTaxiDriver(c);
  const { data } = await admin.from("profiles").select("taxi_on, taxi_vehicle").eq("id", c.get("uid")).maybeSingle();
  return c.json({ on: !!data?.taxi_on, vehicle: data?.taxi_vehicle ?? null });
});
partners.post("/taxi/mode", async (c) => {
  needTaxiDriver(c);
  const b = await parseBody(c, z.object({ on: z.boolean(), vehicle: z.enum(TAXI_VEHICLES).optional() }));
  if (b.on && !b.vehicle) throw new HttpError(400, "Choose bike, tricycle or car");
  await admin.from("profiles").update({ taxi_on: b.on, ...(b.vehicle ? { taxi_vehicle: b.vehicle } : {}) }).eq("id", c.get("uid"));
  return c.json({ on: b.on, vehicle: b.vehicle ?? null });
});

// Passenger asks for a ride
partners.post("/taxi/rides", async (c) => {
  const p = c.get("profile");
  const b = await parseBody(c, z.object({
    pickup: z.string().min(3).max(200), destination: z.string().min(3).max(200), vehicle: z.enum(TAXI_VEHICLES),
    offer_naira: z.number().int().min(200).max(200000), pay_method: z.enum(["wallet", "cash"]), note: z.string().max(300).optional(),
  }));
  await taxiDue();
  const { count } = await admin.from("taxi_rides").select("id", { count: "exact", head: true }).eq("passenger_id", p.id).in("status", ["open", "accepted", "arrived", "started"]);
  if ((count ?? 0) > 0) throw new HttpError(400, "You already have a trip in progress. Finish or cancel it first.");
  const { data, error } = await admin.from("taxi_rides").insert({
    passenger_id: p.id, pickup: b.pickup, destination: b.destination, vehicle: b.vehicle, offer_kobo: b.offer_naira * 100,
    pay_method: b.pay_method, note: b.note ?? null, state: (p as any).state ?? null, lga: (p as any).lga ?? null, town: (p as any).town ?? null, status: "open",
  }).select("id").single();
  if (error) throw new HttpError(400, error.message);
  return c.json({ id: data.id });
});

// Passenger: my current trip and recent trips, with offers
partners.get("/taxi/rides/mine", async (c) => {
  await taxiDue();
  const uid = c.get("uid");
  const { data: rides } = await admin.from("taxi_rides").select(rideCols).eq("passenger_id", uid).order("created_at", { ascending: false }).limit(20);
  const ids = (rides ?? []).map((r: any) => r.id);
  const { data: offers } = ids.length ? await admin.from("taxi_offers").select("id, ride_id, driver_id, price_kobo, status").in("ride_id", ids).eq("status", "pending") : { data: [] };
  const driverIds = Array.from(new Set([...(offers ?? []).map((o: any) => o.driver_id), ...(rides ?? []).map((r: any) => r.driver_id).filter(Boolean)]));
  const { data: names } = driverIds.length ? await admin.from("public_profiles").select("id, full_name").in("id", driverIds) : { data: [] };
  const { data: veh } = driverIds.length ? await admin.from("profiles").select("id, taxi_vehicle, phone").in("id", driverIds) : { data: [] };
  const nm = new Map((names ?? []).map((n: any) => [n.id, n.full_name])); const vh = new Map((veh ?? []).map((v: any) => [v.id, v]));
  return c.json({ rides: (rides ?? []).map((r: any) => ({
    ...r,
    driver_name: r.driver_id ? nm.get(r.driver_id) ?? "Driver" : null,
    driver_phone: r.driver_id && ["accepted", "arrived", "started"].includes(r.status) ? vh.get(r.driver_id)?.phone ?? null : null,
    offers: (offers ?? []).filter((o: any) => o.ride_id === r.id).map((o: any) => ({ id: o.id, price_kobo: o.price_kobo, driver_name: nm.get(o.driver_id) ?? "Driver", vehicle: vh.get(o.driver_id)?.taxi_vehicle ?? null })),
  })) });
});

// Passenger takes a driver's counter-offer. A wallet fare is held until the trip is done.
partners.post("/taxi/rides/:id/accept-offer", async (c) => {
  const p = c.get("profile");
  const b = await parseBody(c, z.object({ offer_id: z.string().uuid(), pin: pinSchema.optional(), bio: bioSchema.optional() }));
  const { data: ride } = await admin.from("taxi_rides").select("*").eq("id", c.req.param("id")).maybeSingle();
  if (!ride || ride.passenger_id !== p.id) throw new HttpError(404, "Trip not found");
  if (ride.status !== "open") throw new HttpError(400, "This request is no longer open");
  const { data: off } = await admin.from("taxi_offers").select("*").eq("id", b.offer_id).eq("ride_id", ride.id).eq("status", "pending").maybeSingle();
  if (!off) throw new HttpError(400, "That offer is gone. Pick another.");
  if (ride.pay_method === "wallet") await confirmWithPinOrBio(p, b);
  await taxiAssign(ride, off.driver_id, off.price_kobo);
  await admin.from("taxi_offers").update({ status: "accepted" }).eq("id", off.id);
  await admin.from("taxi_offers").update({ status: "rejected" }).eq("ride_id", ride.id).neq("id", off.id);
  return c.json({ ok: true });
});
async function taxiAssign(ride: any, driverId: string, kobo: number) {
  if (driverId === ride.passenger_id) throw new HttpError(400, "You cannot drive your own trip");
  if (ride.pay_method === "wallet") {
    const { error } = await admin.rpc("ledger_post", { p_user: ride.passenger_id, p_amount: -kobo, p_kind: "adjustment", p_ref: ride.id, p_idem: `taxihold:${ride.id}`, p_meta: { reason: "taxi_hold" } });
    if (error) throw new HttpError(400, "Insufficient wallet balance. Fund your wallet or pay cash.");
  }
  const { data: got } = await admin.from("taxi_rides").update({ status: "accepted", driver_id: driverId, agreed_kobo: kobo, held: ride.pay_method === "wallet", accepted_at: new Date().toISOString() })
    .eq("id", ride.id).eq("status", "open").select("id").maybeSingle();
  if (!got) {   // somebody else got there first: give the money back
    if (ride.pay_method === "wallet") await admin.rpc("ledger_post", { p_user: ride.passenger_id, p_amount: kobo, p_kind: "adjustment", p_ref: ride.id, p_idem: `taxihold-undo:${ride.id}`, p_meta: { reason: "taxi_hold_undo" } });
    throw new HttpError(409, "This request was just taken");
  }
  await notify(driverId, "taxi_assigned", "Trip confirmed", "A passenger accepted your price. Head to the pickup point.", { ride: ride.id });
  await notify(ride.passenger_id, "taxi_assigned", "Driver on the way", "Your driver is coming to the pickup point.", { ride: ride.id });
}

// Passenger confirms the trip is finished: wallet fare goes to the driver
partners.post("/taxi/rides/:id/confirm", async (c) => {
  const uid = c.get("uid");
  const { data: ride } = await admin.from("taxi_rides").select("*").eq("id", c.req.param("id")).maybeSingle();
  if (!ride || ride.passenger_id !== uid) throw new HttpError(404, "Trip not found");
  if (ride.status !== "completed") throw new HttpError(400, "The driver has not finished the trip yet");
  await taxiPayout(ride.id);
  return c.json({ ok: true });
});

// Either side cancels before the trip starts
partners.post("/taxi/rides/:id/cancel", async (c) => {
  const uid = c.get("uid");
  const { data: ride } = await admin.from("taxi_rides").select("*").eq("id", c.req.param("id")).maybeSingle();
  if (!ride || (ride.passenger_id !== uid && ride.driver_id !== uid)) throw new HttpError(404, "Trip not found");
  if (!["open", "accepted", "arrived"].includes(ride.status)) throw new HttpError(400, "This trip can no longer be cancelled");
  const by = ride.passenger_id === uid ? "passenger" : "driver";
  const { data: got } = await admin.from("taxi_rides").update({ status: "cancelled", cancel_reason: `Cancelled by ${by}` }).eq("id", ride.id).in("status", ["open", "accepted", "arrived"]).select("id").maybeSingle();
  if (!got) throw new HttpError(409, "Trip already changed");
  await taxiRefund(ride, `cancelled by ${by}`);
  await admin.from("taxi_offers").update({ status: "rejected" }).eq("ride_id", ride.id).eq("status", "pending");
  const other = by === "passenger" ? ride.driver_id : ride.passenger_id;
  if (other) await notify(other, "taxi_cancelled", "Trip cancelled", `The ${by} cancelled this trip.`, { ride: ride.id });
  return c.json({ ok: true });
});

// Driver: open requests near me (same state), with my own offer if I already answered
partners.get("/taxi/rides/open", async (c) => {
  needTaxiDriver(c);
  await taxiDue();
  const uid = c.get("uid");
  const { data: me } = await admin.from("profiles").select("taxi_on, taxi_vehicle, state, lga").eq("id", uid).maybeSingle();
  if (!me?.taxi_on) throw new HttpError(403, "Turn on Taxi mode to see trip requests");
  let q = admin.from("taxi_rides").select(rideCols + ", lga, town").eq("status", "open").neq("passenger_id", uid).eq("vehicle", me.taxi_vehicle).order("created_at", { ascending: false }).limit(40);
  if (me.state) q = q.eq("state", me.state);
  const { data: rides } = await q;
  const ids = (rides ?? []).map((r: any) => r.id);
  const { data: mine } = ids.length ? await admin.from("taxi_offers").select("ride_id, price_kobo, status").eq("driver_id", uid).in("ride_id", ids) : { data: [] };
  const mm = new Map((mine ?? []).map((o: any) => [o.ride_id, o]));
  return c.json({ rides: (rides ?? []).map((r: any) => ({ ...r, my_offer_kobo: mm.get(r.id)?.price_kobo ?? null })).sort((a: any, b: any) => Number(b.lga === me.lga) - Number(a.lga === me.lga)) });
});
// Driver: same price = accept now, other price = counter-offer
partners.post("/taxi/rides/:id/offer", async (c) => {
  needTaxiDriver(c);
  const uid = c.get("uid");
  const b = await parseBody(c, z.object({ price_naira: z.number().int().min(200).max(200000) }));
  const { data: me } = await admin.from("profiles").select("taxi_on, taxi_vehicle").eq("id", uid).maybeSingle();
  if (!me?.taxi_on) throw new HttpError(403, "Turn on Taxi mode first");
  const { data: ride } = await admin.from("taxi_rides").select("*").eq("id", c.req.param("id")).maybeSingle();
  if (!ride || ride.status !== "open") throw new HttpError(400, "This request is no longer open");
  if (ride.passenger_id === uid) throw new HttpError(400, "You cannot answer your own request");
  if (ride.vehicle !== me.taxi_vehicle) throw new HttpError(400, "This request needs a " + ride.vehicle);
  const kobo = b.price_naira * 100;
  if (kobo === ride.offer_kobo) {
    if (ride.pay_method === "wallet") throw new HttpError(400, "Wallet trips are confirmed by the passenger. Send your price as an offer instead.");
    await taxiAssign(ride, uid, kobo);
    return c.json({ accepted: true });
  }
  await admin.from("taxi_offers").upsert({ ride_id: ride.id, driver_id: uid, price_kobo: kobo, status: "pending" }, { onConflict: "ride_id,driver_id" });
  await notify(ride.passenger_id, "taxi_offer", "New taxi offer", `A driver offered ₦${b.price_naira.toLocaleString()} for your trip.`, { ride: ride.id });
  return c.json({ accepted: false });
});
// Driver: my current and recent trips
partners.get("/taxi/rides/driving", async (c) => {
  needTaxiDriver(c);
  await taxiDue();
  const { data } = await admin.from("taxi_rides").select(rideCols).eq("driver_id", c.get("uid")).order("created_at", { ascending: false }).limit(30);
  const ids = Array.from(new Set((data ?? []).map((r: any) => r.passenger_id)));
  const { data: names } = ids.length ? await admin.from("public_profiles").select("id, full_name").in("id", ids) : { data: [] };
  const { data: ph } = ids.length ? await admin.from("profiles").select("id, phone").in("id", ids) : { data: [] };
  const nm = new Map((names ?? []).map((n: any) => [n.id, n.full_name])); const pm = new Map((ph ?? []).map((n: any) => [n.id, n.phone]));
  const bps = await riderBps();
  return c.json({ fee_bps: bps, rides: (data ?? []).map((r: any) => ({ ...r, passenger_name: nm.get(r.passenger_id) ?? "Passenger", passenger_phone: ["accepted", "arrived", "started"].includes(r.status) ? pm.get(r.passenger_id) ?? null : null })) });
});
partners.post("/taxi/rides/:id/status", async (c) => {
  needTaxiDriver(c);
  const b = await parseBody(c, z.object({ status: z.enum(["arrived", "started", "completed"]) }));
  const { data: ride } = await admin.from("taxi_rides").select("*").eq("id", c.req.param("id")).maybeSingle();
  if (!ride || ride.driver_id !== c.get("uid")) throw new HttpError(404, "Trip not found");
  const order = ["accepted", "arrived", "started", "completed"];
  if (order.indexOf(b.status) !== order.indexOf(ride.status) + 1) throw new HttpError(400, "Follow the steps in order");
  const patch: Record<string, unknown> = { status: b.status };
  if (b.status === "completed") patch.completed_at = new Date().toISOString();
  const { data: got } = await admin.from("taxi_rides").update(patch).eq("id", ride.id).eq("status", ride.status).select("id").maybeSingle();
  if (!got) throw new HttpError(409, "Trip already changed");
  const text = { arrived: "Your driver has arrived.", started: "Your trip has started.", completed: ride.pay_method === "wallet" ? "Trip finished. Please confirm so the driver is paid." : "Trip finished. Pay your driver in cash." }[b.status];
  await notify(ride.passenger_id, "taxi_" + b.status, "Taxi update", text, { ride: ride.id });
  await audit(c.get("uid"), "taxi." + b.status, ride.id);
  return c.json({ ok: true });
});

// ---------- order tracking: seller moves the order along ----------
const PREP_STEPS = ["placed", "accepted", "preparing", "ready", "on_the_way"];
partners.post("/orders/:id/progress", async (c) => {
  const uid = c.get("uid");
  const b = await parseBody(c, z.object({ step: z.enum(["accepted", "preparing", "ready", "on_the_way"]) }));
  const { data: o } = await admin.from("orders").select("id, buyer_id, seller_id, rider_id, status, prep_status, prep_log, item_snapshot, accepted_at").eq("id", c.req.param("id")).maybeSingle();
  if (!o || o.seller_id !== uid) throw new HttpError(404, "Order not found");
  if (o.status !== "held") throw new HttpError(400, `Order is ${o.status}`);
  const cur = PREP_STEPS.indexOf(o.prep_status ?? "placed"), next = PREP_STEPS.indexOf(b.step);
  if (next <= cur) throw new HttpError(400, "That step is already done");
  if (next > cur + 1) throw new HttpError(400, "Please follow the steps in order");
  if (b.step === "on_the_way" && o.rider_id) throw new HttpError(400, "A rider is assigned and will collect this order");
  const log = Array.isArray(o.prep_log) ? o.prep_log : [];
  log.push({ step: b.step, ts: new Date().toISOString() });
  const patch: Record<string, unknown> = { prep_status: b.step, prep_log: log };
  if (b.step === "on_the_way") patch.delivery_status = "on_the_way";
  if (b.step === "accepted" && !o.accepted_at) {
    const es = await getSetting("escrow");
    const hrs = Number((o.item_snapshot?.type === "food" ? es.deliver_hours_food : es.deliver_hours_other) ?? 48);
    patch.accepted_at = new Date().toISOString();
    patch.deliver_by = new Date(Date.now() + hrs * 3600_000).toISOString();
  }
  await admin.from("orders").update(patch).eq("id", o.id);
  const text: Record<string, string> = {
    accepted: "The Partner accepted your order.", preparing: "Your order is being prepared.",
    ready: "Your order is ready.", on_the_way: "Your order is on the way.",
  };
  const partnerCode = b.step === "on_the_way" ? await ensureDeliveryCode(o.id) : "";
  const body = b.step === "on_the_way" ? deliveryCodeText(partnerCode, "Partner") : text[b.step];
  if (partnerCode) await queueEmail(o.buyer_id, "delivery_code", { code: partnerCode, order_ref: shortRef(o.id) });
  await notify(o.buyer_id, "order_" + b.step, "Order update", body, { order: o.id });
  await audit(uid, "order." + b.step, o.id);
  return c.json({ ok: true, step: b.step });
});

// ---------- push subscriptions ----------
// The public half of the sending key. The app needs it to subscribe this device.
partners.get("/push/key", async (c) => {
  const webpush = (await import("npm:web-push@3.6.7")).default;
  const k = await vapidKeys(webpush);
  return c.json({ key: k.pub });
});
partners.post("/push/subscribe", async (c) => {
  const b = await parseBody(c, z.object({ endpoint: z.string().url(), p256dh: z.string(), auth: z.string() }));
  // one device belongs to one account: if someone else signed in on it before, the subscription moves to the new account
  await admin.from("push_subscriptions").upsert({ user_id: c.get("uid"), endpoint: b.endpoint, p256dh: b.p256dh, auth: b.auth, user_agent: (c.req.header("user-agent") ?? "").slice(0, 200) }, { onConflict: "endpoint" });
  return c.json({ ok: true }, 201);
});
partners.post("/push/unsubscribe", async (c) => {
  const b = await parseBody(c, z.object({ endpoint: z.string() }));
  await admin.from("push_subscriptions").delete().eq("endpoint", b.endpoint).eq("user_id", c.get("uid"));
  return c.json({ ok: true });
});

// ----- fake reviews: admins can delete a review, never edit a rating -----
adminRoutes.delete("/admin/reviews/:id", async (c) => {
  need(c, "users");
  const { error } = await admin.from("reviews").delete().eq("id", c.req.param("id"));
  if (error) throw new HttpError(400, error.message);
  await audit(c.get("uid"), "review.deleted", c.req.param("id"), {});
  return c.json({ ok: true });
});

// ---------- live chat with support ----------
export const support = newRouter();

async function needSupportAgent(c: any) {
  const { data } = await admin.from("admin_users").select("role").eq("user_id", c.get("uid")).maybeSingle();
  if (!data || !["super_admin", "support"].includes(data.role)) throw new HttpError(403, "Not allowed");
}

// The customer's current chat: the open ticket and its messages
support.get("/support/chat", async (c) => {
  const uid = c.get("uid");
  const { data: t } = await admin.from("support_tickets").select("*").eq("user_id", uid).eq("status", "open")
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (!t) return c.json({ ticket: null, messages: [] });
  const { data: m } = await admin.from("support_messages").select("id, sender_role, body, created_at")
    .eq("ticket_id", t.id).order("created_at").limit(300);
  return c.json({ ticket: t, messages: m ?? [] });
});

// Send a message. Starts a new chat when there is no open one.
support.post("/support/chat", async (c) => {
  const uid = c.get("uid");
  const b = await parseBody(c, z.object({ body: z.string().trim().min(1).max(2000) }));
  const since = new Date(Date.now() - 60_000).toISOString();
  const { count } = await admin.from("support_messages").select("id", { count: "exact", head: true })
    .eq("sender_id", uid).eq("sender_role", "user").gte("created_at", since);
  if ((count ?? 0) >= 12) throw new HttpError(429, "You are sending messages too fast. Wait a moment.");
  let { data: t } = await admin.from("support_tickets").select("id").eq("user_id", uid).eq("status", "open")
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (!t) {
    const r = await admin.from("support_tickets").insert({ user_id: uid, subject: b.body.slice(0, 80) }).select("id").single();
    if (r.error) throw new HttpError(400, r.error.message);
    t = r.data;
  }
  const { data: m, error } = await admin.from("support_messages")
    .insert({ ticket_id: t!.id, sender_id: uid, sender_role: "user", body: b.body })
    .select("id, sender_role, body, created_at").single();
  if (error) throw new HttpError(400, error.message);
  await admin.from("support_tickets").update({ last_message_at: m.created_at, last_sender: "user", needs_reply: true }).eq("id", t!.id);
  return c.json({ ticket_id: t!.id, message: m }, 201);
});

support.post("/support/chat/close", async (c) => {
  await admin.from("support_tickets").update({ status: "closed", closed_at: new Date().toISOString() })
    .eq("user_id", c.get("uid")).eq("status", "open");
  return c.json({ ok: true });
});

// ----- support team inbox -----
support.get("/admin/support", async (c) => {
  await needSupportAgent(c);
  const status = c.req.query("status") === "closed" ? "closed" : "open";
  const { data: tickets } = await admin.from("support_tickets")
    .select("id, status, subject, last_message_at, last_sender, needs_reply, created_at, user_id, profiles(full_name, phone, email, role)")
    .eq("status", status).order("last_message_at", { ascending: false }).limit(100);
  return c.json({ tickets: tickets ?? [] });
});
support.get("/admin/support/:id", async (c) => {
  await needSupportAgent(c);
  const { data: t } = await admin.from("support_tickets")
    .select("id, status, subject, user_id, created_at, profiles(full_name, phone, email, role)").eq("id", c.req.param("id")).maybeSingle();
  if (!t) throw new HttpError(404, "Chat not found");
  const { data: m } = await admin.from("support_messages").select("id, sender_role, body, created_at")
    .eq("ticket_id", t.id).order("created_at").limit(500);
  return c.json({ ticket: t, messages: m ?? [] });
});
support.post("/admin/support/:id/reply", async (c) => {
  await needSupportAgent(c);
  const b = await parseBody(c, z.object({ body: z.string().trim().min(1).max(2000) }));
  const { data: t } = await admin.from("support_tickets").select("id, user_id, status").eq("id", c.req.param("id")).maybeSingle();
  if (!t) throw new HttpError(404, "Chat not found");
  if (t.status !== "open") throw new HttpError(400, "This chat is closed");
  const { data: m, error } = await admin.from("support_messages")
    .insert({ ticket_id: t.id, sender_id: c.get("uid"), sender_role: "agent", body: b.body })
    .select("id, sender_role, body, created_at").single();
  if (error) throw new HttpError(400, error.message);
  await admin.from("support_tickets").update({ last_message_at: m.created_at, last_sender: "agent", needs_reply: false }).eq("id", t.id);
  await notify(t.user_id, "support_reply", "Ememart Support replied", b.body.slice(0, 120), { ticket: t.id });
  return c.json({ message: m }, 201);
});
// Contact details shown in the app's Help Center (WhatsApp number, email, reply note)
support.put("/admin/support-contact", async (c) => {
  await needSupportAgent(c);
  const b = await parseBody(c, z.object({
    whatsapp: z.string().trim().regex(/^\d{0,15}$/, "WhatsApp number: digits only with the country code, no + or spaces").default(""),
    email: z.string().trim().email().max(120),
    reply_note: z.string().trim().max(120).default(""),
  }));
  if (b.whatsapp && b.whatsapp.length < 8) throw new HttpError(400, "WhatsApp number is too short");
  const { error } = await admin.from("app_settings").upsert({ key: "support_contact", value: b, updated_at: new Date().toISOString() });
  if (error) throw new HttpError(400, error.message);
  await audit(c.get("uid"), "support.contact_updated", "support_contact", b);
  return c.json({ ok: true, contact: b });
});

support.post("/admin/support/:id/close", async (c) => {
  await needSupportAgent(c);
  const { data: t } = await admin.from("support_tickets").select("id, user_id").eq("id", c.req.param("id")).maybeSingle();
  if (!t) throw new HttpError(404, "Chat not found");
  await admin.from("support_tickets").update({ status: "closed", closed_at: new Date().toISOString(), needs_reply: false }).eq("id", t.id);
  await audit(c.get("uid"), "support.closed", t.id, {});
  return c.json({ ok: true });
});


// ---------- Cloudinary (post photos) ----------
// Secrets needed: CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET
async function cldSign(params: Record<string, string | number>): Promise<string> {
  const secret = Deno.env.get("CLOUDINARY_API_SECRET");
  if (!secret) throw new Error("Missing secret: CLOUDINARY_API_SECRET");
  const str = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join("&") + secret;
  const buf = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
export async function cloudinaryDestroy(publicId: string): Promise<boolean> {
  const cloud = Deno.env.get("CLOUDINARY_CLOUD_NAME"), key = Deno.env.get("CLOUDINARY_API_KEY");
  if (!cloud || !key) return false;
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = await cldSign({ public_id: publicId, timestamp, invalidate: "true" });
  const fd = new FormData();
  fd.set("public_id", publicId); fd.set("timestamp", String(timestamp)); fd.set("invalidate", "true");
  fd.set("api_key", key); fd.set("signature", signature);
  const r = await fetch(`https://api.cloudinary.com/v1_1/${cloud}/image/destroy`, { method: "POST", body: fd });
  const j = await r.json().catch(() => ({}));
  return r.ok && (j.result === "ok" || j.result === "not found");
}

// ---------- photo upload to Cloudinary ----------
// The app asks for a signed ticket here, then sends the photo straight to Cloudinary.
// The API secret never leaves the server. Each user can only write inside their own folder.
export const media = newRouter();
const mediaHits = new Map<string, number[]>();
media.post("/media/sign", async (c) => {
  const uid = c.get("uid");
  const cloud = Deno.env.get("CLOUDINARY_CLOUD_NAME"), key = Deno.env.get("CLOUDINARY_API_KEY");
  if (!cloud || !key || !Deno.env.get("CLOUDINARY_API_SECRET")) throw new HttpError(503, "Photo storage is not set up yet");
  const now = Date.now();
  const hits = (mediaHits.get(uid) ?? []).filter((t) => now - t < 3600_000);
  if (hits.length >= 60) throw new HttpError(429, "Too many uploads. Try again later.");
  hits.push(now); mediaHits.set(uid, hits);
  const timestamp = Math.floor(now / 1000);
  const public_id = `ememart-posts/${uid}/${now}-${Math.floor(Math.random() * 1e6)}`;
  const signature = await cldSign({ public_id, timestamp });
  return c.json({ cloud_name: cloud, api_key: key, timestamp, public_id, signature });
});

// ---------- 6-digit delivery code ----------
// Created when the order goes "on the way". Kept in order_codes, which only the server can read.
async function ensureDeliveryCode(orderId: string): Promise<string> {
  const { data: ex } = await admin.from("order_codes").select("code").eq("order_id", orderId).maybeSingle();
  if (ex) return ex.code;
  const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, "0");
  const { error } = await admin.from("order_codes").insert({ order_id: orderId, code });
  if (error) {
    const { data } = await admin.from("order_codes").select("code").eq("order_id", orderId).maybeSingle();
    if (data) return data.code;
    throw new HttpError(500, "Could not create the delivery code");
  }
  return code;
}
function deliveryCodeText(code: string, who: string): string {
  return `Your order is on the way. Your delivery code is ${code}. Give it to the ${who} only when you have your order in your hands. Entering it releases the payment right away.`;
}

// ===== Referrals, loyalty points, tips, transfers, spoiled-food reports =====
export const extras = newRouter();
const rpcErr = (e: { message: string } | null) => {
  if (!e) return;
  const m = e.message || "";
  if (/violates check|balance_kobo|wallets_/i.test(m)) throw new HttpError(400, "Insufficient wallet balance");
  throw new HttpError(400, m.replace(/^.*?exception:?\s*/i, "") || "Something went wrong");
};

// who invited me, how many friends, and what I earned
extras.get("/referral/me", async (c) => {
  const p = c.get("profile");
  const cfg = await getSetting("referral").catch(() => ({ enabled: false }));
  const { count } = await admin.from("profiles").select("id", { count: "exact", head: true }).eq("referred_by", p.id);
  const { data: paid } = await admin.from("ledger_entries").select("amount_kobo").eq("user_id", p.id).like("idempotency_key", "referral:%");
  const earned = (paid ?? []).reduce((a: number, r: { amount_kobo: number }) => a + Number(r.amount_kobo), 0);
  return c.json({ code: p.id, invited: count ?? 0, rewarded: (paid ?? []).length, earned_kobo: earned, settings: cfg });
});

// a new person tells us who invited them (works once, and only for new accounts)
extras.post("/referral/claim", async (c) => {
  const p = c.get("profile");
  const b = await parseBody(c, z.object({ code: z.string().uuid() }));
  if (b.code === p.id) return c.json({ ok: false, reason: "self" });
  if ((p as unknown as { referred_by?: string | null }).referred_by) return c.json({ ok: false, reason: "already" });
  if (Date.now() - new Date((p as unknown as { created_at: string }).created_at).getTime() > 7 * 86_400_000) return c.json({ ok: false, reason: "too_late" });
  const { count } = await admin.from("ledger_entries").select("id", { count: "exact", head: true }).eq("user_id", p.id).eq("kind", "funding");
  if ((count ?? 0) > 0) return c.json({ ok: false, reason: "already_funded" });
  const { data: ref } = await admin.from("profiles").select("id").eq("id", b.code).maybeSingle();
  if (!ref) return c.json({ ok: false, reason: "unknown" });
  await admin.from("profiles").update({ referred_by: ref.id }).eq("id", p.id).is("referred_by", null);
  return c.json({ ok: true });
});

extras.get("/loyalty/me", async (c) => {
  const p = c.get("profile");
  const cfg = await getSetting("loyalty").catch(() => ({ enabled: false }));
  const { data } = await admin.from("profiles").select("loyalty_points").eq("id", p.id).single();
  return c.json({ points: data?.loyalty_points ?? 0, settings: cfg });
});

extras.post("/loyalty/redeem", async (c) => {
  const p = c.get("profile");
  const b = await parseBody(c, z.object({ points: z.number().int().min(1).max(10_000_000) }));
  const { data, error } = await admin.rpc("loyalty_redeem", { p_user: p.id, p_points: b.points });
  rpcErr(error);
  return c.json({ balance_kobo: data });
});

// the Customer thanks the rider once the order is delivered
extras.post("/orders/:id/tip", async (c) => {
  const p = c.get("profile");
  const b = await parseBody(c, z.object({ amount_kobo: z.number().int().min(1000).max(5_000_000), pin: pinSchema.optional(), bio: bioSchema.optional() }));
  const cfg = await getSetting<{ enabled?: boolean }>("tips").catch(() => ({ enabled: true }));
  if (cfg.enabled === false) throw new HttpError(400, "Tips are switched off right now");
  const { data: o } = await admin.from("orders").select("id, buyer_id, rider_id, status, delivery_status, tip_kobo").eq("id", c.req.param("id")).maybeSingle();
  if (!o || o.buyer_id !== p.id) throw new HttpError(404, "Order not found");
  if (!o.rider_id) throw new HttpError(400, "This order had no rider");
  if (!(o.delivery_status === "delivered" || o.status === "delivered" || o.status === "released")) throw new HttpError(400, "You can tip once the order is delivered");
  if (Number(o.tip_kobo) > 0) throw new HttpError(400, "You already tipped for this order");
  await assertDailySpend(p, b.amount_kobo);
  await confirmWithPinOrBio(p, b);
  const { data, error } = await admin.rpc("wallet_transfer", { p_from: p.id, p_to: o.rider_id, p_amount: b.amount_kobo, p_idem: `tip:${o.id}`, p_reason: "tip" });
  rpcErr(error);
  await admin.from("orders").update({ tip_kobo: b.amount_kobo }).eq("id", o.id);
  await notify(o.rider_id, "tip", "You got a tip", `${money(b.amount_kobo)} was added to your wallet.`, { order: o.id });
  return c.json({ balance_kobo: data });
});

// send money to another Ememart user by account ID, email or phone
extras.post("/wallet/transfer", async (c) => {
  const p = c.get("profile");
  const b = await parseBody(c, z.object({ recipient: z.string().trim().min(3).max(120), amount_kobo: z.number().int().min(1).max(100_000_000), pin: pinSchema.optional(), bio: bioSchema.optional() }));
  const rules = await getRules();
  if (b.amount_kobo < rules.min_transfer_kobo) throw new HttpError(400, `The smallest transfer is ${money(rules.min_transfer_kobo)}`);
  const r = b.recipient;
  let q = admin.from("profiles").select("id, full_name, status");
  if (/^[0-9a-f-]{36}$/i.test(r)) q = q.eq("id", r.toLowerCase());
  else if (r.includes("@")) q = q.eq("email", r.toLowerCase());
  else q = q.eq("phone", r);
  const { data: to } = await q.maybeSingle();
  if (!to) throw new HttpError(404, "We could not find that person. Check the account ID, email or phone number.");
  if (to.id === p.id) throw new HttpError(400, "You cannot send money to yourself");
  if (to.status !== "active") throw new HttpError(400, "That account cannot receive money right now");
  await assertPinCooldown(p);
  await assertDailySpend(p, b.amount_kobo);
  await confirmWithPinOrBio(p, b);
  const id = crypto.randomUUID();
  const { data, error } = await admin.rpc("wallet_transfer", { p_from: p.id, p_to: to.id, p_amount: b.amount_kobo, p_idem: `xfer:${id}`, p_reason: "transfer" });
  rpcErr(error);
  await notify(to.id, "transfer_in", "Money received", `${money(b.amount_kobo)} from ${p.full_name || "an Ememart user"} is in your wallet.`, {});
  return c.json({ balance_kobo: data, to_name: to.full_name });
});

// the Customer reports spoiled food from a delivered order
extras.post("/quality/report", async (c) => {
  const p = c.get("profile");
  const b = await parseBody(c, z.object({ order_id: z.string().uuid(), note: z.string().trim().max(500).optional() }));
  const { data, error } = await admin.rpc("quality_report", { p_reporter: p.id, p_order: b.order_id, p_note: b.note ?? "" });
  rpcErr(error);
  return c.json(data);
});

// admin: the programme settings in one place
adminRoutes.put("/admin/settings/programs", async (c) => {
  need(c, "finance");
  const kobo = z.number().int().min(0).max(1_000_000_000);
  const b = await parseBody(c, z.object({
    referral: z.object({ enabled: z.boolean(), reward_kobo: kobo, min_deposit_kobo: kobo }).optional(),
    loyalty: z.object({ enabled: z.boolean(), spend_kobo_per_point: z.number().int().min(100).max(100_000_000), redeem_points: z.number().int().min(1).max(1_000_000), redeem_kobo: kobo }).optional(),
    tips: z.object({ enabled: z.boolean(), amounts_kobo: z.array(z.number().int().min(1000).max(5_000_000)).min(1).max(6) }).optional(),
    quality: z.object({ enabled: z.boolean(), suspend_after: z.number().int().min(1).max(100), penalty_kobo: kobo }).optional(),
    disputes: z.object({ ack_hours: z.number().int().min(1).max(720), resolve_hours: z.number().int().min(1).max(720) }).optional(),
    retention: z.object({ food_hours: z.number().int().min(1).max(168), food_open_hours: z.number().int().min(1).max(168), post_days: z.number().int().min(1).max(365) }).optional(),
  }));
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(b)) {
    if (!v) continue;
    const { data: row } = await admin.from("app_settings").select("value").eq("key", key).maybeSingle();
    const cur = (row?.value ?? {}) as Record<string, unknown>;
    if (key === "retention" && Number((v as { food_open_hours: number }).food_open_hours) > Number((v as { food_hours: number }).food_hours)) throw new HttpError(400, "Food must stay open for less time than it stays on the app");
    const next = { ...cur, ...(v as Record<string, unknown>) };
    const { error } = await admin.from("app_settings").upsert({ key, value: next, updated_at: new Date().toISOString() });
    if (error) throw new HttpError(400, error.message);
    await audit(c.get("uid"), `settings.${key}_updated`, key, { before: cur, after: next });
    out[key] = next;
  }
  return c.json({ ok: true, settings: out });
});

const app = new Hono<AppEnv>().basePath("/api");

app.use("*", async (c, next) => {
  if (c.req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  await next();
  for (const [k, v] of Object.entries(corsHeaders)) c.res.headers.set(k, v);
});

app.get("/health", (c) => c.json({ ok: true }));

// Slow down anyone sending too many requests. Strict limits on the calls that move money or touch the PIN.
const ip = (c: any) => (c.req.header("x-forwarded-for") ?? "").split(",")[0].trim() || "unknown";
const STRICT: [RegExp, number, number][] = [   // path, tries, seconds
  [/\/wallet\/withdraw$/, 6, 600],
  [/\/wallet\/transfer$/, 10, 600],
  [/\/me\/pin/, 10, 600],
  [/\/me\/bio\/(register|remove)/, 10, 600],
  [/\/me\/delete$/, 3, 3600],
  [/\/wallet\/fund/, 20, 600],
];
const tooMany = () => new HttpError(429, "Too many requests. Please wait a moment and try again.");

// Everything below needs a signed-in, non-suspended user.
app.use("*", async (c, next) => {
  if (c.req.path.includes("/auth/bio/")) { if (await overLimit(`ip:bio:${ip(c)}`, 30, 60)) throw tooMany(); return next(); }
  if (c.req.path.endsWith("/health")) return next();
  const token = c.req.header("Authorization")?.replace(/^Bearer /i, "");
  if (!token) throw new HttpError(401, "Not signed in");
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data.user) throw new HttpError(401, "Session expired. Sign in again.");
  const { data: profile } = await admin.from("profiles").select("*").eq("id", data.user.id).single();
  if (!profile) throw new HttpError(403, "Profile missing");
  if ((profile as Profile).status !== "active") {
    const pr = profile as Profile;
    throw new HttpError(403, `Your account is ${pr.banned ? "banned" : "suspended"}${pr.suspended_reason ? ": " + pr.suspended_reason : ""}. Contact support if you think this is a mistake.`);
  }
  c.set("uid", data.user.id);
  c.set("email", data.user.email ?? null);
  c.set("profile", profile as Profile);
  if (c.req.method !== "GET") {
    if (await overLimit(`u:${data.user.id}:all`, 90, 60)) throw tooMany();
    for (const [re, n, secs] of STRICT) if (re.test(c.req.path) && (await overLimit(`u:${data.user.id}:${re.source}`, n, secs))) throw tooMany();
  }
  await next();
});

app.route("/", me);
app.route("/", wallet);
app.route("/", extras);
app.route("/", orders);
app.route("/", market);
app.route("/", partners);
app.route("/", adminRoutes);
app.route("/", support);
app.route("/", media);

app.onError((err, c) => {
  if (err instanceof HttpError) return c.json({ error: err.message }, err.status as 400);
  console.error(err); // visible in Supabase function logs; never leaked to the client
  return c.json({ error: "Something went wrong" }, 500);
});
app.notFound((c) => c.json({ error: "Not found" }, 404));

Deno.serve(app.fetch);
