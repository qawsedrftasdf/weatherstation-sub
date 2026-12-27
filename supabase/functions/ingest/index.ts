// ingest — receives one reading from the ESP32 and stores it in public.weather_readings.
//
// Request: POST, Content-Type: application/json, Authorization: Bearer <device token>
// The token is looked up by SHA-256 hash in public.devices. Deployed with verify_jwt = false
// because the device token is not a Supabase JWT; authorization happens here.
// Values are stored raw. Only type/format checks are done, no physical range filtering.

import { createClient } from "npm:@supabase/supabase-js@2";

const MAX_BODY_BYTES = 4096;

function secretKey(): string {
  const raw = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (raw) {
    try {
      const keys = JSON.parse(raw);
      if (typeof keys.default === "string") return keys.default;
    } catch (_) {
      // fall through to legacy key
    }
  }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
}

const admin = createClient(Deno.env.get("SUPABASE_URL")!, secretKey(), {
  auth: { persistSession: false, autoRefreshToken: false },
});

function reply(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

// Numbers that may be null (sensor read failure).
const REAL_FIELDS = ["temperature_c", "humidity_pct", "pressure_hpa", "lux"] as const;
// Integers with format limits: [min, max].
const INT_FIELDS: Record<string, [number, number]> = {
  uptime_s: [0, Number.MAX_SAFE_INTEGER],
  rssi_dbm: [-127, 0],
  uv_raw: [0, 4095],
  uv_mv: [0, 32767],
  rain_raw: [0, 4095],
};

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return reply(405, { error: "POST only" });

  const auth = req.headers.get("authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (token.length < 16) return reply(401, { error: "missing or short device token" });

  const { data: device, error: devErr } = await admin
    .from("devices")
    .select("device_id, active")
    .eq("token_sha256", await sha256Hex(token))
    .maybeSingle();
  if (devErr) return reply(500, { error: "device lookup failed" });
  if (!device || !device.active) return reply(401, { error: "unknown or inactive device" });

  const text = await req.text();
  if (text.length > MAX_BODY_BYTES) return reply(413, { error: "body too large" });

  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error();
    body = parsed;
  } catch (_) {
    return reply(400, { error: "body must be a JSON object" });
  }

  if (body.device_id !== undefined && body.device_id !== device.device_id) {
    return reply(400, { error: `device_id does not match token (expected ${device.device_id})` });
  }

  const row: Record<string, unknown> = { device_id: device.device_id };

  if (body.fw !== undefined) {
    if (typeof body.fw !== "string" || body.fw.length > 32) return reply(400, { error: "fw must be a short string" });
    row.fw = body.fw;
  }

  for (const f of REAL_FIELDS) {
    const v = body[f];
    if (v === undefined || v === null) {
      row[f] = null;
    } else if (typeof v === "number" && Number.isFinite(v)) {
      row[f] = v;
    } else {
      return reply(400, { error: `${f} must be a number or null` });
    }
  }

  for (const [f, [min, max]] of Object.entries(INT_FIELDS)) {
    const v = body[f];
    if (v === undefined || v === null) {
      row[f] = null;
    } else if (typeof v === "number" && Number.isInteger(v) && v >= min && v <= max) {
      row[f] = v;
    } else {
      return reply(400, { error: `${f} must be an integer in ${min}..${max}` });
    }
  }

  const { data, error } = await admin.from("weather_readings").insert(row).select("id, received_at").single();
  if (error) return reply(500, { error: "insert failed" });

  return reply(201, { ok: true, id: data.id, received_at: data.received_at });
});
