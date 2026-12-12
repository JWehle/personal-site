// Cloudflare Worker for jannettw.com/api/*: telemetry ingest + read API.
//
// This file is a copy of what runs in the Cloudflare dashboard
// (Workers & Pages -> the worker -> Edit code). Paste it there to deploy.
// Bindings: D1 database as `DB`, secret `API_TOKEN`.
//
// Devices:
//   - Home ESP32 (temperature / humidity): table `readings`. Unchanged.
//   - 16-channel thermistor logger: table `logger_readings`
//     (see worker/schema-thermistor-logger.sql; one statement per line, no
//     comments, because the D1 dashboard console rejects those). Columns:
//     boot = random id picked at power-on, seq = sample counter since then,
//     ts = server time minus the sample's age, t1..t16 = channel temps (NULL
//     when open), batt_v NULL without a battery, rssi = RSSI of the upload.
//     It uses the same two URLs,
//     so no new routes or WAF rules are needed:
//       POST /api/ingest   with {"kind":"thermistor-logger", ...}
//       GET  /api/readings?source=thermistor-logger&hours=N

const LOGGER_KIND = "thermistor-logger";
const LOGGER_DEFAULT_DEVICE = "c6-thermistor-logger-1";
const LOGGER_CHANNELS = 16;
const LOGGER_MAX_READINGS = 500;
const LOGGER_MAX_AGE_S = 7 * 24 * 3600;
const LOGGER_MAX_POINTS = 720; // chart points per range, averaged server-side
const LOGGER_COLUMNS = [
  "device_id", "boot", "seq", "ts",
  ...Array.from({ length: LOGGER_CHANNELS }, (_, i) => `t${i + 1}`),
  "sht_temp_c", "sht_rh", "batt_v", "batt_pct", "rssi",
];
// D1 allows 100 bound parameters per statement: 4 rows x 25 columns.
const LOGGER_ROWS_PER_INSERT = Math.floor(100 / LOGGER_COLUMNS.length);

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    const corsHeaders = {
      "Access-Control-Allow-Origin": "https://jannettw.com",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    };

    const json = (data, status = 200, extraHeaders = {}) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": "application/json", ...corsHeaders, ...extraHeaders },
      });

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // 1) ESP32 data ingestion endpoint
    if (url.pathname === "/api/ingest" && request.method === "POST") {
      const auth = request.headers.get("Authorization") || "";
      const expected = `Bearer ${env.API_TOKEN || ""}`;
      if (!env.API_TOKEN || auth !== expected) {
        return json({ error: "Unauthorized" }, 401);
      }

      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON" }, 400);
      }

      // 16-channel thermistor logger batch
      if (body && !Array.isArray(body) && body.kind === LOGGER_KIND) {
        return ingestLogger(body, env, json);
      }

      // Home ESP32 (original format)
      const items = Array.isArray(body) ? body : [body];
      const stmt = env.DB.prepare(
        "INSERT INTO readings (device_id, ts, temp_c, humidity, rssi) VALUES (?1, ?2, ?3, ?4, ?5)"
      );

      const batch = [];
      for (const item of items) {
        if (
          typeof item?.temp_c !== "number" ||
          typeof item?.humidity !== "number"
        ) {
          continue;
        }
        const ts = typeof item.ts === "number" && item.ts > 0
          ? Math.floor(item.ts)
          : Math.floor(Date.now() / 1000);
        const deviceId = typeof item.device_id === "string" && item.device_id.trim()
          ? item.device_id.trim()
          : "esp32s3-home-1";
        const rssi = typeof item.rssi === "number" ? Math.round(item.rssi) : null;

        batch.push(stmt.bind(deviceId, ts, item.temp_c, item.humidity, rssi));
      }

      if (batch.length === 0) {
        return json({ error: "No valid readings" }, 400);
      }

      await env.DB.batch(batch);
      return json({ ok: true, inserted: batch.length });
    }

    // 2) Webpage read endpoint
    if (url.pathname === "/api/readings" && request.method === "GET") {
      if (url.searchParams.get("source") === LOGGER_KIND) {
        return readLogger(url, env, ctx, corsHeaders);
      }

      const hoursParam = Number(url.searchParams.get("hours") || "24");
      const hours = Number.isFinite(hoursParam) && hoursParam > 0
        ? Math.min(hoursParam, 8760)
        : 24;
      const cutoffTs = Math.floor(Date.now() / 1000) - hours * 3600;

      const { results } = await env.DB.prepare(
        `SELECT device_id, ts, temp_c, humidity, rssi
         FROM readings
         WHERE ts >= ?1
         ORDER BY ts ASC
         LIMIT 10000`
      )
        .bind(cutoffTs)
        .all();

      return json({ readings: results || [] }, 200, { "Cache-Control": "no-store" });
    }

    return json({ error: "Not found" }, 404);
  },
};

// ---- 16-channel thermistor logger ------------------------------------------

// A finite number within [min, max], else null.
function inRange(value, min, max) {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max
    ? value
    : null;
}

// The device has no wall clock: each reading carries its age in seconds at
// upload time, and the server's clock turns that into a timestamp. (boot, seq)
// identifies a reading, so a batch that is re-sent after a lost response is
// ignored instead of duplicated.
async function ingestLogger(body, env, json) {
  const deviceId = typeof body.device_id === "string" && body.device_id.trim()
    ? body.device_id.trim().slice(0, 64)
    : LOGGER_DEFAULT_DEVICE;
  const boot = Number.isInteger(body.boot) && body.boot >= 0 ? body.boot : 0;
  const rssiValue = inRange(body.rssi, -127, 0);
  const rssi = rssiValue === null ? null : Math.round(rssiValue);
  const readings = Array.isArray(body.readings) ? body.readings : [];
  if (readings.length > LOGGER_MAX_READINGS) {
    return json({ error: `At most ${LOGGER_MAX_READINGS} readings per request` }, 413);
  }

  const now = Math.floor(Date.now() / 1000);
  const rows = [];
  for (const r of readings) {
    if (!Number.isInteger(r?.seq) || r.seq < 0) continue;
    const age = inRange(r.age, 0, LOGGER_MAX_AGE_S);
    if (age === null) continue;
    const t = Array.isArray(r.t) ? r.t : [];
    const temps = Array.from({ length: LOGGER_CHANNELS }, (_, i) => inRange(t[i], -55, 150));
    const pct = inRange(r.bp, 0, 100);
    rows.push([
      deviceId, boot, r.seq, now - Math.floor(age),
      ...temps,
      inRange(r.st, -45, 130),
      inRange(r.rh, 0, 100),
      inRange(r.bv, 0, 5.5),
      pct === null ? null : Math.round(pct),
      rssi,
    ]);
  }
  if (rows.length === 0) {
    return json({ error: "No valid readings" }, 400);
  }

  const rowPlaceholder = `(${LOGGER_COLUMNS.map(() => "?").join(",")})`;
  const statements = [];
  for (let i = 0; i < rows.length; i += LOGGER_ROWS_PER_INSERT) {
    const chunk = rows.slice(i, i + LOGGER_ROWS_PER_INSERT);
    statements.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO logger_readings (${LOGGER_COLUMNS.join(",")})
         VALUES ${chunk.map(() => rowPlaceholder).join(",")}`
      ).bind(...chunk.flat())
    );
  }
  const results = await env.DB.batch(statements);
  const inserted = results.reduce((sum, r) => sum + (r.meta?.changes || 0), 0);

  // Device health counters (resets, brownouts, upload failures...) go on the
  // newest row of the batch. Needs the `diag` column; if it isn't there yet,
  // skip it rather than failing the upload.
  if (body.diag && typeof body.diag === "object") {
    const newest = rows.reduce((a, b) => (b[2] > a[2] ? b : a));
    try {
      await env.DB.prepare(
        "UPDATE logger_readings SET diag = ?1 WHERE device_id = ?2 AND boot = ?3 AND seq = ?4"
      )
        .bind(JSON.stringify(body.diag).slice(0, 1000), deviceId, boot, newest[2])
        .run();
    } catch {
      // column missing: run the ALTER TABLE in schema-thermistor-logger.sql
    }
  }
  return json({ ok: true, received: rows.length, inserted });
}

// Returns readings averaged into at most LOGGER_MAX_POINTS time buckets, plus
// the newest raw reading. Responses are cached at the edge for a short time
// so a long range isn't re-read from D1 on every page refresh.
async function readLogger(url, env, ctx, corsHeaders) {
  const hoursParam = Number(url.searchParams.get("hours") || "24");
  const hours = Number.isFinite(hoursParam) && hoursParam > 0
    ? Math.min(hoursParam, 8760)
    : 24;
  const deviceParam = url.searchParams.get("device_id");
  const deviceId = deviceParam && deviceParam.trim()
    ? deviceParam.trim().slice(0, 64)
    : LOGGER_DEFAULT_DEVICE;
  const ttl = hours <= 24 ? 60 : hours <= 168 ? 300 : 900;

  const cache = caches.default;
  const cacheKey = new Request(
    `https://jannettw.com/api/readings?source=${LOGGER_KIND}&device_id=${encodeURIComponent(deviceId)}&hours=${hours}`
  );
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  const bucketS = Math.max(60, Math.ceil((hours * 3600) / LOGGER_MAX_POINTS));
  const cutoffTs = Math.floor(Date.now() / 1000) - hours * 3600;
  const channelCols = Array.from(
    { length: LOGGER_CHANNELS },
    (_, i) => `ROUND(AVG(t${i + 1}), 2) AS t${i + 1}`
  ).join(", ");

  const [series, latest] = await env.DB.batch([
    env.DB.prepare(
      `SELECT CAST(AVG(ts) AS INTEGER) AS ts, COUNT(*) AS n, ${channelCols},
              ROUND(AVG(sht_temp_c), 2) AS sht_temp_c,
              ROUND(AVG(sht_rh), 1) AS sht_rh,
              ROUND(AVG(batt_v), 3) AS batt_v,
              ROUND(AVG(batt_pct)) AS batt_pct,
              ROUND(AVG(rssi)) AS rssi
       FROM logger_readings
       WHERE device_id = ?1 AND ts >= ?2
       GROUP BY CAST(ts / ?3 AS INTEGER)
       ORDER BY 1 ASC`
    ).bind(deviceId, cutoffTs, bucketS),
    env.DB.prepare(
      `SELECT * FROM logger_readings WHERE device_id = ?1 ORDER BY ts DESC LIMIT 1`
    ).bind(deviceId),
  ]);

  const response = new Response(
    JSON.stringify({
      device_id: deviceId,
      hours,
      bucket_s: bucketS,
      readings: series.results || [],
      latest: (latest.results && latest.results[0]) || null,
    }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": `public, max-age=${ttl}`,
        ...corsHeaders,
      },
    }
  );
  ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}
