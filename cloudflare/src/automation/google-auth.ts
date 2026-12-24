import { z } from "zod";
import type { Env } from "../types";
import { WorkerError } from "./http";

const ServiceAccountSchema = z.object({
  client_email: z.string().email(),
  private_key: z.string().min(1),
  token_uri: z.string().url().default("https://oauth2.googleapis.com/token"),
});

const TokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().optional(),
});

const DEFAULT_SCOPES = [
  "https://www.googleapis.com/auth/analytics.readonly",
  "https://www.googleapis.com/auth/webmasters",
];

function base64UrlEncode(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
}

function pemToDer(pem: string): ArrayBuffer {
  const stripped = pem
    .replace(/-----BEGIN [A-Z ]+-----/g, "")
    .replace(/-----END [A-Z ]+-----/g, "")
    .replace(/\s+/g, "");
  const binary = atob(stripped);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

/** Sign an RS256 Google OAuth2 Service Account JWT using WebCrypto. */
export async function createServiceAccountJwt(
  input: {
    readonly clientEmail: string;
    readonly privateKeyPem: string;
    readonly tokenUri?: string;
    readonly scopes?: readonly string[];
    readonly nowSec?: number;
  },
): Promise<string> {
  const now = input.nowSec ?? Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const payload = {
    iss: input.clientEmail,
    scope: (input.scopes ?? DEFAULT_SCOPES).join(" "),
    aud: input.tokenUri ?? "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  };
  const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}`;
  const cryptoKey = await crypto.subtle.importKey(
    "pkcs8",
    pemToDer(input.privateKeyPem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}

export function hasGoogleCredentials(env: Env): boolean {
  if (env.GOOGLE_SERVICE_ACCOUNT_JSON && env.GOOGLE_SERVICE_ACCOUNT_JSON.trim() !== "") {
    return true;
  }
  return Boolean(
    env.GOOGLE_OAUTH_REFRESH_TOKEN?.trim() &&
      env.GOOGLE_OAUTH_CLIENT_ID?.trim() &&
      env.GOOGLE_OAUTH_CLIENT_SECRET?.trim(),
  );
}

/**
 * Exchange Service Account JSON (RS256 JWT) or OAuth2 refresh token for a Google access token.
 * Returns null cleanly when no Google credentials are configured.
 */
export async function getGoogleAccessToken(
  env: Env,
  signal: AbortSignal,
  scopes: readonly string[] = DEFAULT_SCOPES,
): Promise<string | null> {
  if (env.GOOGLE_SERVICE_ACCOUNT_JSON && env.GOOGLE_SERVICE_ACCOUNT_JSON.trim() !== "") {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON);
    } catch {
      throw new WorkerError("google-auth-invalid-json");
    }
    const sa = ServiceAccountSchema.parse(parsedJson);
    const assertion = await createServiceAccountJwt({
      clientEmail: sa.client_email,
      privateKeyPem: sa.private_key,
      tokenUri: sa.token_uri,
      scopes,
    });
    const body = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    });
    const response = await fetch(sa.token_uri, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new WorkerError(`google-auth-http-${response.status}`, response.status >= 500);
    }
    const tokenData = TokenResponseSchema.parse(await response.json());
    return tokenData.access_token;
  }

  if (
    env.GOOGLE_OAUTH_REFRESH_TOKEN?.trim() &&
    env.GOOGLE_OAUTH_CLIENT_ID?.trim() &&
    env.GOOGLE_OAUTH_CLIENT_SECRET?.trim()
  ) {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: env.GOOGLE_OAUTH_REFRESH_TOKEN.trim(),
      client_id: env.GOOGLE_OAUTH_CLIENT_ID.trim(),
      client_secret: env.GOOGLE_OAUTH_CLIENT_SECRET.trim(),
    });
    const response = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new WorkerError(`google-auth-http-${response.status}`, response.status >= 500);
    }
    const tokenData = TokenResponseSchema.parse(await response.json());
    return tokenData.access_token;
  }

  return null;
}
