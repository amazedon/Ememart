// supabase/functions/jobs/index.ts
// FUNCTION NAME (type this exactly in Supabase): jobs
// Settings: turn Verify JWT OFF (it is protected by the x-cron-secret header instead).
// Called every 5 minutes by the schedule SQL in DEPLOY.md.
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

// Housekeeping that SQL alone cannot do. Called every 5 minutes by pg_cron (see DEPLOY.md).
//   supabase functions deploy jobs --no-verify-jwt     (protected by the x-cron-secret header instead)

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

async function drainStorageQueue() {
  const { data } = await admin.from("storage_delete_queue").select("id, bucket, path").order("id").limit(500);
  if (!data?.length) return 0;
  const byBucket = new Map<string, { ids: number[]; paths: string[] }>();
  for (const r of data) {
    const b = byBucket.get(r.bucket) ?? { ids: [], paths: [] };
    b.ids.push(r.id); b.paths.push(r.path); byBucket.set(r.bucket, b);
  }
  let removed = 0;
  for (const [bucket, b] of byBucket) {
    // photos kept on Cloudinary are stored as "cld:<public id>"
    const cld = b.paths.map((p, i) => ({ p, id: b.ids[i] })).filter((x) => x.p.startsWith("cld:"));
    if (cld.length) {
      const done: number[] = [];
      for (const x of cld) {
        try { if (await cloudinaryDestroy(x.p.slice(4))) done.push(x.id); } catch (e) { console.error("cloudinary delete failed", x.p, e); }
      }
      if (done.length) { await admin.from("storage_delete_queue").delete().in("id", done); removed += done.length; }
      const keep = b.paths.map((p, i) => ({ p, id: b.ids[i] })).filter((x) => !x.p.startsWith("cld:"));
      b.paths = keep.map((x) => x.p); b.ids = keep.map((x) => x.id);
      if (!b.paths.length) continue;
    }
    const { error } = await admin.storage.from(bucket).remove(b.paths);
    if (error) { console.error("storage remove failed", bucket, error.message); continue; } // retried next run
    await admin.from("storage_delete_queue").delete().in("id", b.ids);
    removed += b.ids.length;
  }
  return removed;
}

// Withdrawals left "pending" (timeout / network error): ask Squad what happened.
async function reconcileWithdrawals() {
  const olderThan = new Date(Date.now() - 2 * 60_000).toISOString();
  const { data } = await admin.from("withdrawals").select("*").eq("status", "pending").lte("created_at", olderThan).limit(50);
  let done = 0;
  for (const w of data ?? []) {
    if (!w.squad_ref) continue;
    try {
      const r = await requeryTransfer(w.squad_ref);
      const code = Number(r.data?.status ?? r.httpStatus);
      const desc = String(r.data?.data?.response_description ?? r.data?.message ?? "").toLowerCase();
      const ageMin = (Date.now() - new Date(w.created_at).getTime()) / 60_000;
      if (code === 200 && desc.includes("success")) {
        await admin.from("withdrawals").update({ status: "success" }).eq("id", w.id); done++;
        await queueEmail(w.user_id, "withdrawal", { amount: money(Number(w.amount_kobo)), bank: `Bank ******${String(w.account_number).slice(-4)}` });
      } else if (code === 412 || (code === 404 && ageMin > 30)) {   // reversed / never reached the bank
        await admin.rpc("ledger_post", { p_user: w.user_id, p_amount: Number(w.amount_kobo), p_kind: "withdrawal_reversal", p_ref: w.id, p_idem: `wdrev:${w.id}` });
        if (Number(w.squad_fee_kobo) + Number(w.platform_fee_kobo) > 0) await admin.rpc("ledger_post", { p_user: w.user_id, p_amount: Number(w.squad_fee_kobo) + Number(w.platform_fee_kobo), p_kind: "adjustment", p_ref: w.id, p_idem: `wdchgback:${w.id}`, p_meta: { reason: "withdrawal_charges_returned" } });
        if (Number(w.platform_fee_kobo) > 0) await admin.rpc("ledger_post", { p_user: "00000000-0000-0000-0000-000000000001", p_amount: -Number(w.platform_fee_kobo), p_kind: "adjustment", p_ref: w.id, p_idem: `wdfeerev:${w.id}`, p_meta: { reason: "withdrawal_fee_returned" } });
        await admin.from("withdrawals").update({ status: "failed" }).eq("id", w.id);
        await audit(null, "withdrawal.auto_reversed", w.id, { code }); done++;
        await queueEmail(w.user_id, "withdrawal_failed", { amount: money(Number(w.amount_kobo)), bank: `Bank ******${String(w.account_number).slice(-4)}` });
      }
      // anything else: still unknown, try again next run. Finance can see it in /admin/finance/withdrawals
    } catch (e) { console.error("requery failed", w.id, e); }
  }
  return done;
}

async function expireTiers() {
  const { data } = await admin.from("profiles").update({ tier: "free", tier_expires_at: null })
    .neq("tier", "free").lte("tier_expires_at", new Date().toISOString()).select("id");
  return data?.length ?? 0;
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

// Notifications created by the database (food closing warnings, post deletion warnings, freshness reminders)
// have no push yet (pushed_at is null). Send them here, then mark them done.
async function pushPending() {
  const { data } = await admin.from("notifications").select("id, user_id, title, body, data").is("pushed_at", null)
    .gte("created_at", new Date(Date.now() - 6 * 3600_000).toISOString()).order("created_at").limit(200);
  if (!data?.length) return 0;
  await admin.from("notifications").update({ pushed_at: new Date().toISOString() }).in("id", data.map((n: any) => n.id));
  for (const n of data) await sendPush(n.user_id, n.title, n.body ?? "", n.data ?? {});
  return data.length;
}

Deno.serve(async (req) => {
  const given = req.headers.get("x-cron-secret") ?? "";
  if (!timingSafeEqual(given, env("CRON_SECRET"))) return new Response("Forbidden", { status: 403 });
  const result = {
    storage_removed: await drainStorageQueue(),
    withdrawals_settled: await reconcileWithdrawals(),
    tiers_expired: await expireTiers(),
    emails: await (async () => {
      await flushEmails(40);
      await admin.from("email_outbox").delete().eq("status", "sent").lt("created_at", new Date(Date.now() - 30 * 86400_000).toISOString());
      const { count } = await admin.from("email_outbox").select("id", { count: "exact", head: true }).eq("status", "pending");
      return { still_waiting: count ?? 0 };
    })(),
    pushes_sent: await pushPending(),
    rate_rows_cleaned: await (async () => { await admin.from("rate_limits").delete().lt("window_start", new Date(Date.now() - 86400_000).toISOString()); return true; })(),
  };
  return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
});
