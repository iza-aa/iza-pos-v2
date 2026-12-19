const encoder = new TextEncoder();

const toBase64Url = (value: Uint8Array | string) => {
  const bytes = typeof value === "string" ? encoder.encode(value) : value;
  let binary = "";
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
};

const fromBase64Url = (value: string) => {
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);

  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
};

const getSupabaseJwtSecret = () => {
  const secret = process.env.SUPABASE_JWT_SECRET;
  if (!secret) {
    throw new Error("SUPABASE_JWT_SECRET is required to sign JWTs for Supabase RLS.");
  }
  return secret;
};

export type AppRole = "owner" | "manager" | "staff" | "customer";

export interface SupabaseJwtPayload {
  role: "authenticated";
  app_role: AppRole;
  user_role?: AppRole;
  sub: string;
  staff_type?: string;
  exp: number;
}

export async function createSupabaseJwt(payload: Omit<SupabaseJwtPayload, 'exp'> & { expiresInSeconds?: number }) {
  const header = {
    alg: "HS256",
    typ: "JWT",
  };

  const now = Math.floor(Date.now() / 1000);
  const ttl = payload.expiresInSeconds || (8 * 60 * 60); // Default 8 hours
  
  const fullPayload: SupabaseJwtPayload = {
    role: payload.role,
    app_role: payload.app_role,
    user_role: payload.app_role,
    sub: payload.sub,
    staff_type: payload.staff_type,
    exp: now + ttl,
  };

  const encodedHeader = toBase64Url(JSON.stringify(header));
  const encodedPayload = toBase64Url(JSON.stringify(fullPayload));
  const dataToSign = `${encodedHeader}.${encodedPayload}`;

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(getSupabaseJwtSecret()),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(dataToSign));
  const encodedSignature = toBase64Url(new Uint8Array(signature));

  return `${dataToSign}.${encodedSignature}`;
}

/**
 * Checks a token this server signed and returns its payload, or null when the
 * signature, expiry or role does not match. Never throws on bad input.
 */
export async function verifySupabaseJwt(
  token: string,
  requiredAppRole: AppRole,
): Promise<SupabaseJwtPayload | null> {
  if (typeof token !== "string" || token.length === 0 || token.length > 4096) return null;

  const parts = token.split(".");
  if (parts.length !== 3) return null;

  const secret = process.env.SUPABASE_JWT_SECRET;
  if (!secret) return null;

  const [encodedHeader, encodedPayload, encodedSignature] = parts;

  try {
    const header = JSON.parse(new TextDecoder().decode(fromBase64Url(encodedHeader)));
    if (header?.alg !== "HS256") return null;

    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );

    const signed = await crypto.subtle.verify(
      "HMAC",
      key,
      fromBase64Url(encodedSignature),
      encoder.encode(`${encodedHeader}.${encodedPayload}`)
    );

    if (!signed) return null;

    const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(encodedPayload)));
    const isExpired =
      typeof payload?.exp !== "number" || payload.exp <= Math.floor(Date.now() / 1000);

    if (isExpired || payload.app_role !== requiredAppRole || typeof payload.sub !== "string" || !payload.sub) {
      return null;
    }

    return payload as SupabaseJwtPayload;
  } catch {
    return null;
  }
}
