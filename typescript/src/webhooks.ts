/**
 * Standard Webhooks verification with WebCrypto (DESIGN.md section 12). No API key needed;
 * works in Node 18+, Deno, Bun, edge runtimes and browsers.
 */

import { WebhookVerificationError } from "./errors.js";
import { isObj, parseWebhookEvent, type WebhookEvent } from "./models.js";
import { importNodeModule, readEnv } from "./runtime.js";

export const DEFAULT_TOLERANCE_SECONDS = 300;

/** The raw request body. Verify the bytes you received: re-serialised JSON never matches. */
export type WebhookPayload = string | Uint8Array | ArrayBuffer;

/** fetch `Headers`, Node `IncomingHttpHeaders`, a plain object, a `Map` or `[name, value]` pairs. */
export type HeadersLike =
  | Headers
  | Record<string, string | string[] | undefined>
  | Iterable<readonly [string, string]>
  | { forEach(cb: (value: string, key: string) => void): void };

export interface VerifyOptions {
  /** Allowed clock skew in seconds (default 300). */
  tolerance?: number;
}

function headerMap(headers: HeadersLike): Map<string, string> {
  const out = new Map<string, string>();
  const put = (key: unknown, value: unknown): void => {
    if (Array.isArray(value)) value = value[0];
    if (typeof key === "string" && typeof value === "string" && !out.has(key.toLowerCase())) {
      out.set(key.toLowerCase(), value);
    }
  };
  if (typeof (headers as Headers).forEach === "function" && !Array.isArray(headers)) {
    (headers as { forEach(cb: (value: string, key: string) => void): void }).forEach((v, k) => {
      put(k, v);
    });
  } else if (typeof (headers as Iterable<unknown>)[Symbol.iterator] === "function") {
    for (const pair of headers as Iterable<readonly [string, string]>) put(pair[0], pair[1]);
  } else {
    for (const [k, v] of Object.entries(headers as Record<string, unknown>)) put(k, v);
  }
  return out;
}

const encoder = new TextEncoder();

function payloadBytes(payload: WebhookPayload): Uint8Array {
  if (typeof payload === "string") return encoder.encode(payload);
  if (payload instanceof Uint8Array) return payload;
  if (payload instanceof ArrayBuffer) return new Uint8Array(payload);
  throw new TypeError(
    "webhook payload must be the raw body (string, Uint8Array/Buffer or ArrayBuffer), not parsed JSON",
  );
}

const STRICT_BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function decodeBase64(value: string): Uint8Array {
  const bin = atob(value);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function subtle(): Promise<SubtleCrypto> {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c?.subtle) return c.subtle;
  // Node 18 without the global: fall back to node:crypto's WebCrypto.
  const mod = await importNodeModule<{ webcrypto: Crypto }>("crypto");
  return mod.webcrypto.subtle;
}

function secretKey(secret: string | undefined): Uint8Array {
  const value = secret ?? readEnv("FRAMEQUERY_WEBHOOK_SECRET");
  if (!value) {
    throw new WebhookVerificationError(
      "No webhook secret. Pass one or set the FRAMEQUERY_WEBHOOK_SECRET environment variable.",
      "invalid_secret",
    );
  }
  const raw = value.startsWith("whsec_") ? value.slice("whsec_".length) : value;
  let key: Uint8Array;
  try {
    if (!STRICT_BASE64.test(raw) || raw.length % 4 !== 0) throw new Error("not base64");
    key = decodeBase64(raw);
  } catch {
    throw new WebhookVerificationError("The webhook secret is not valid base64.", "invalid_secret");
  }
  if (key.length === 0) throw new WebhookVerificationError("The webhook secret is empty.", "invalid_secret");
  return key;
}

/**
 * Verify a webhook delivery; throws {@link WebhookVerificationError} if it is not genuine.
 * `secret` defaults to `FRAMEQUERY_WEBHOOK_SECRET`.
 */
export async function verifyWebhook(
  payload: WebhookPayload,
  headers: HeadersLike,
  secret?: string,
  options: VerifyOptions = {},
): Promise<void> {
  const tolerance = options.tolerance ?? DEFAULT_TOLERANCE_SECONDS;
  const h = headerMap(headers);
  const id = h.get("webhook-id");
  const timestamp = h.get("webhook-timestamp");
  const signature = h.get("webhook-signature");
  if (id === undefined || timestamp === undefined || signature === undefined) {
    const missing = (
      [
        ["webhook-id", id],
        ["webhook-timestamp", timestamp],
        ["webhook-signature", signature],
      ] as const
    )
      .filter(([, v]) => v === undefined)
      .map(([n]) => n);
    throw new WebhookVerificationError(`Missing webhook header(s): ${missing.join(", ")}`, "missing_header");
  }

  const tsText = timestamp.trim();
  if (!/^[0-9]+$/.test(tsText)) {
    throw new WebhookVerificationError("webhook-timestamp is not an integer Unix time.", "invalid_timestamp");
  }
  const ts = Number(tsText);
  const now = Math.floor(Date.now() / 1000);
  if (now - ts > tolerance) {
    throw new WebhookVerificationError("The webhook timestamp is too old (possible replay).", "timestamp_too_old");
  }
  if (ts - now > tolerance) {
    throw new WebhookVerificationError("The webhook timestamp is in the future.", "timestamp_too_new");
  }

  const keyBytes = secretKey(secret);
  const crypto = await subtle();
  const key = await crypto.importKey("raw", keyBytes as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, [
    "verify",
  ]);
  const prefix = encoder.encode(`${id}.${tsText}.`);
  const body = payloadBytes(payload);
  const signed = new Uint8Array(prefix.length + body.length);
  signed.set(prefix, 0);
  signed.set(body, prefix.length);

  let matched = false;
  for (const entry of signature.split(" ")) {
    const comma = entry.indexOf(",");
    if (comma < 0 || entry.slice(0, comma) !== "v1") continue;
    let sig: Uint8Array;
    try {
      sig = decodeBase64(entry.slice(comma + 1));
    } catch {
      continue;
    }
    // subtle.verify compares in constant time.
    if (await crypto.verify("HMAC", key, sig as BufferSource, signed as BufferSource)) matched = true;
  }
  if (!matched) {
    throw new WebhookVerificationError("No webhook signature matches the payload.", "invalid_signature");
  }
}

/** Verify, then parse the body into a {@link WebhookEvent} (`event.id` is `webhook-id`). */
export async function unwrapWebhook(
  payload: WebhookPayload,
  headers: HeadersLike,
  secret?: string,
  options: VerifyOptions = {},
): Promise<WebhookEvent> {
  await verifyWebhook(payload, headers, secret, options);
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes(payload)));
  } catch {
    throw new WebhookVerificationError("The webhook body is not valid JSON.", "invalid_payload");
  }
  if (!isObj(body)) {
    throw new WebhookVerificationError("The webhook body is not a JSON object.", "invalid_payload");
  }
  return parseWebhookEvent(body, headerMap(headers).get("webhook-id") as string);
}
