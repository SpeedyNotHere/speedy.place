const ORIGIN = "https://speedy.place";
const COOKIE = "__Host-speedy_session";
const SESSION_DAYS = 30;
const PBKDF2_ITERATIONS = 100000;
const encoder = new TextEncoder();

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers }
  });
}

function cors(request) {
  const origin = request.headers.get("Origin");
  if (origin !== ORIGIN) return {};
  return {
    "access-control-allow-origin": ORIGIN,
    "access-control-allow-credentials": "true",
    "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
    "access-control-allow-headers": "Content-Type, X-File-Name",
    "vary": "Origin"
  };
}

function cookie(value, maxAge) {
  return `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

function clearCookie() {
  return `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

function validOrigin(request) {
  return request.headers.get("Origin") === ORIGIN;
}

function normalizeUsername(value) {
  return String(value || "").trim().toLowerCase();
}

function validUsername(value) {
  return /^[a-z0-9_]{3,20}$/.test(value);
}

async function digest(value) {
  const bytes = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return [...new Uint8Array(bytes)].map(x => x.toString(16).padStart(2, "0")).join("");
}

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function toBase64(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

function fromBase64(value) {
  return Uint8Array.from(atob(value), c => c.charCodeAt(0));
}

async function hashPassword(password, salt = crypto.getRandomValues(new Uint8Array(16))) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    key,
    256
  );
  return `pbkdf2-sha256$${PBKDF2_ITERATIONS}$${toBase64(salt)}$${toBase64(bits)}`;
}

async function verifyPassword(password, stored) {
  const [algorithm, iterations, saltText, expectedText] = String(stored || "").split("$");
  if (algorithm !== "pbkdf2-sha256" || Number(iterations) !== PBKDF2_ITERATIONS || !saltText || !expectedText) return false;
  const actual = fromBase64((await hashPassword(password, fromBase64(saltText))).split("$")[3]);
  const expected = fromBase64(expectedText);
  if (actual.length !== expected.length) return false;
  let mismatch = 0;
  for (let i = 0; i < actual.length; i++) mismatch |= actual[i] ^ expected[i];
  return mismatch === 0;
}

async function readBody(request, maxBytes = 1_100_000) {
  const raw = await request.text();
  if (encoder.encode(raw).length > maxBytes) throw new Error("request_too_large");
  try { return JSON.parse(raw || "{}"); } catch { throw new Error("invalid_json"); }
}

async function createSession(db, userId, role) {
  const token = randomToken();
  const tokenHash = await digest(token);
  const expires = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
  await db.prepare("INSERT INTO sessions (token_hash, user_id, role, expires_at, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(tokenHash, userId, role, expires, new Date().toISOString()).run();
  return token;
}

async function getSession(request, db) {
  const raw = request.headers.get("Cookie") || "";
  const match = raw.match(new RegExp("(?:^|;\\s*)" + COOKIE + "=([^;]+)"));
  if (!match) return null;
  const tokenHash = await digest(match[1]);
  const row = await db.prepare(
    "SELECT s.user_id, s.role, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?"
  ).bind(tokenHash, new Date().toISOString()).first();
  return row || null;
}

async function requireSession(request, env) {
  return getSession(request, env.DB);
}

async function handle(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  const headers = cors(request);

  if (method === "OPTIONS") {
    if (!validOrigin(request)) return new Response(null, { status: 403 });
    return new Response(null, { status: 204, headers });
  }

  // The health endpoint is public and may be opened directly in a browser,
  // where no Origin header is sent. Keep origin checks on all account APIs.
  if (method === "GET" && path === "/api/health") {
    try {
      await env.DB.prepare("SELECT 1 AS ok").first();
      return json({ ok: true, service: "speedy-chart-accounts", database: "connected" }, 200, headers);
    } catch (error) {
      console.error("chart-accounts health database check failed", error?.message, error?.stack);
      return json({ ok: true, service: "speedy-chart-accounts", database: "error" }, 503, headers);
    }
  }
  if (request.headers.get("Origin") !== ORIGIN) return json({ error: "origin_not_allowed" }, 403, headers);

  try {
    if (path.startsWith("/api/published-charts") || path.startsWith("/api/admin/published-charts")) {
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS published_charts (id TEXT PRIMARY KEY, chart_id TEXT NOT NULL UNIQUE REFERENCES charts(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, title TEXT NOT NULL, document_json TEXT NOT NULL, thumbnail_data_url TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)").run();
    }

    if (method === "POST" && path === "/api/register") {
      if (!validOrigin(request)) return json({ error: "origin_not_allowed" }, 403, headers);
      const body = await readBody(request, 4096);
      const username = normalizeUsername(body.username);
      const password = String(body.password || "");
      if (!validUsername(username)) return json({ error: "username_must_be_3_to_20_characters_using_letters_numbers_or_underscores" }, 400, headers);
      if (username === "admin") return json({ error: "username_unavailable" }, 409, headers);
      if (password.length < 10 || password.length > 128) return json({ error: "password_must_be_10_to_128_characters" }, 400, headers);
      const exists = await env.DB.prepare("SELECT id FROM users WHERE username = ?").bind(username).first();
      if (exists) return json({ error: "username_unavailable" }, 409, headers);
      const id = crypto.randomUUID();
      const passwordHash = await hashPassword(password);
      await env.DB.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, 'user', ?)")
        .bind(id, username, passwordHash, new Date().toISOString()).run();
      const token = await createSession(env.DB, id, "user");
      return json({ user: { id, username, role: "user" } }, 201, { ...headers, "set-cookie": cookie(token, SESSION_DAYS * 86400) });
    }

    if (method === "POST" && (path === "/api/login" || path === "/api/admin/login")) {
      const body = await readBody(request, 4096);
      const username = normalizeUsername(body.username);
      const password = String(body.password || "");
      const isAdminLogin = path === "/api/admin/login" || (path === "/api/login" && username === normalizeUsername(env.ADMIN_USERNAME || "admin"));
      if (isAdminLogin) {
        const expectedUsername = normalizeUsername(env.ADMIN_USERNAME || "admin");
        if (!env.SPEEDY_ADMIN_KEY || username !== expectedUsername || !password) {
          return json({ error: "invalid_credentials" }, 401, headers);
        }
        const suppliedHash = await digest(password);
        const expectedHash = await digest(env.SPEEDY_ADMIN_KEY);
        if (suppliedHash.length !== expectedHash.length) return json({ error: "invalid_credentials" }, 401, headers);
        let mismatch = 0;
        for (let i = 0; i < suppliedHash.length; i++) mismatch |= suppliedHash.charCodeAt(i) ^ expectedHash.charCodeAt(i);
        if (mismatch !== 0) return json({ error: "invalid_credentials" }, 401, headers);
        let admin = await env.DB.prepare("SELECT id, username FROM users WHERE username = ?").bind(expectedUsername).first();
        if (!admin) {
          const id = crypto.randomUUID();
          await env.DB.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, '', 'admin', ?)")
            .bind(id, expectedUsername, new Date().toISOString()).run();
          admin = { id, username: expectedUsername };
        } else {
          await env.DB.prepare("UPDATE users SET role = 'admin' WHERE id = ?").bind(admin.id).run();
        }
        await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(admin.id).run();
        const token = await createSession(env.DB, admin.id, "admin");
        return json({ user: { id: admin.id, username: admin.username, role: "admin" } }, 200, { ...headers, "set-cookie": cookie(token, SESSION_DAYS * 86400) });
      }
      const user = await env.DB.prepare("SELECT id, username, password_hash, role FROM users WHERE username = ?").bind(username).first();
      if (!user || user.role !== "user" || !(await verifyPassword(password, user.password_hash))) {
        return json({ error: "invalid_credentials" }, 401, headers);
      }
      const token = await createSession(env.DB, user.id, "user");
      return json({ user: { id: user.id, username: user.username, role: "user" } }, 200, { ...headers, "set-cookie": cookie(token, SESSION_DAYS * 86400) });
    }

    if (method === "POST" && path === "/api/logout") {
      const session = await getSession(request, env.DB);
      if (session) {
        const raw = request.headers.get("Cookie") || "";
        const match = raw.match(new RegExp("(?:^|;\\s*)" + COOKIE + "=([^;]+)"));
        if (match) await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await digest(match[1])).run();
      }
      return json({ ok: true }, 200, { ...headers, "set-cookie": clearCookie() });
    }

    if (method === "GET" && path === "/api/me") {
      const session = await requireSession(request, env);
      return json({ user: session ? { id: session.user_id, username: session.username, role: session.role } : null }, 200, headers);
    }

    if (method === "GET" && path === "/api/published-charts") {
      const result = await env.DB.prepare("SELECT id, title, document_json, thumbnail_data_url, created_at, updated_at FROM published_charts ORDER BY updated_at DESC LIMIT 100").all();
      return json({ charts: (result.results || []).map(row => ({ id: row.id, title: row.title, document: JSON.parse(row.document_json), thumbnail: row.thumbnail_data_url, created_at: row.created_at, updated_at: row.updated_at })) }, 200, headers);
    }

    const publishedAudioMatch = path.match(/^\/api\/published-charts\/([a-f0-9-]{36})\/audio$/i);
    if (method === "GET" && publishedAudioMatch) {
      const published = await env.DB.prepare("SELECT chart_id, user_id FROM published_charts WHERE id = ?").bind(publishedAudioMatch[1]).first();
      if (!published) return json({ error: "published_chart_not_found" }, 404, headers);
      if (!env.CHARTS_BUCKET) return json({ error: "audio_storage_unavailable" }, 503, headers);
      const object = await env.CHARTS_BUCKET.get("users/" + published.user_id + "/charts/" + published.chart_id + "/audio");
      if (!object) return json({ error: "published_audio_not_found" }, 404, headers);
      return new Response(object.body, { status: 200, headers: { ...headers, "content-type": object.httpMetadata?.contentType || "application/octet-stream", "content-length": String(object.size), "cache-control": "public, max-age=3600", "content-disposition": "inline" } });
    }

    const session = await requireSession(request, env);
    if (!session) return json({ error: "authentication_required" }, 401, headers);

    if (path.startsWith("/api/admin/")) {
      if (session.role !== "admin") return json({ error: "admin_required" }, 403, headers);

      if (method === "GET" && path === "/api/admin/stats") {
        const [users, charts, sessions] = await Promise.all([
          env.DB.prepare("SELECT COUNT(*) AS count FROM users WHERE role != 'admin'").first(),
          env.DB.prepare("SELECT COUNT(*) AS count FROM charts").first(),
          env.DB.prepare("SELECT COUNT(*) AS count FROM sessions WHERE expires_at > ?").bind(new Date().toISOString()).first()
        ]);
        return json({ users: users?.count || 0, charts: charts?.count || 0, active_sessions: sessions?.count || 0 }, 200, headers);
      }

      if (method === "GET" && path === "/api/admin/users") {
        const result = await env.DB.prepare(
          "SELECT u.id, u.username, u.role, u.created_at, (SELECT COUNT(*) FROM charts c WHERE c.user_id = u.id) AS chart_count, (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.expires_at > ?) AS active_sessions FROM users u WHERE u.role != 'admin' ORDER BY u.created_at DESC"
        ).bind(new Date().toISOString()).all();
        return json({ users: result.results || [] }, 200, headers);
      }

      if (method === "GET" && path === "/api/admin/charts") {
        const result = await env.DB.prepare(
          "SELECT c.id, c.title, c.created_at, c.updated_at, u.username FROM charts c JOIN users u ON u.id = c.user_id ORDER BY c.updated_at DESC LIMIT 500"
        ).all();
        return json({ charts: result.results || [] }, 200, headers);
      }

      if (method === "GET" && path === "/api/admin/published-charts") {
        const result = await env.DB.prepare("SELECT id, chart_id, title, thumbnail_data_url, created_at, updated_at FROM published_charts WHERE user_id = ? ORDER BY updated_at DESC").bind(session.user_id).all();
        return json({ charts: result.results || [] }, 200, headers);
      }

      if (method === "POST" && path === "/api/admin/published-charts") {
        const body = await readBody(request, 1400000);
        const chartId = String(body.chartId || "");
        const chart = await env.DB.prepare("SELECT id, title, document_json FROM charts WHERE id = ? AND user_id = ?").bind(chartId, session.user_id).first();
        if (!chart) return json({ error: "admin_chart_not_found" }, 404, headers);
        const thumbnail = String(body.thumbnail || "");
        if (!(thumbnail.startsWith("data:image/png;base64,") || thumbnail.startsWith("data:image/jpeg;base64,") || thumbnail.startsWith("data:image/webp;base64,")) || !/^[A-Za-z0-9+/=]+$/.test(thumbnail.split(",")[1] || "")) return json({ error: "thumbnail_required_png_jpg_or_webp" }, 400, headers);
        if (thumbnail.length > 360000) return json({ error: "thumbnail_too_large_max_260kb" }, 413, headers);
        const document = JSON.stringify(body.document ?? JSON.parse(chart.document_json));
        if (encoder.encode(document).length > 900000) return json({ error: "chart_too_large" }, 413, headers);
        const chartDocument = JSON.parse(document);
        if (!chartDocument.audio || chartDocument.audio.storage !== "r2") return json({ error: "music_file_required_before_publishing" }, 400, headers);
        if (!env.CHARTS_BUCKET || !(await env.CHARTS_BUCKET.head("users/" + session.user_id + "/charts/" + chartId + "/audio"))) return json({ error: "uploaded_music_file_missing" }, 400, headers);
        const title = String(body.title || chart.title || "untitled chart").trim().slice(0, 100) || "untitled chart";
        const now = new Date().toISOString();
        const existing = await env.DB.prepare("SELECT id, created_at FROM published_charts WHERE user_id = ? AND (chart_id = ? OR lower(title) = lower(?)) ORDER BY CASE WHEN chart_id = ? THEN 0 ELSE 1 END LIMIT 1").bind(session.user_id, chartId, title, chartId).first();
        const id = existing?.id || crypto.randomUUID(), createdAt = existing?.created_at || now;
        if (existing) {
          await env.DB.prepare("UPDATE published_charts SET chart_id = ?, title = ?, document_json = ?, thumbnail_data_url = ?, updated_at = ? WHERE id = ? AND user_id = ?").bind(chartId, title, document, thumbnail, now, id, session.user_id).run();
        } else {
          await env.DB.prepare("INSERT INTO published_charts (id, chart_id, user_id, title, document_json, thumbnail_data_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").bind(id, chartId, session.user_id, title, document, thumbnail, createdAt, now).run();
        }
        return json({ ok: true, updated: !!existing, chart: { id, chart_id: chartId, title, created_at: createdAt, updated_at: now } }, existing ? 200 : 201, headers);
      }

      const publishedDeleteId = path.startsWith("/api/admin/published-charts/") ? path.slice("/api/admin/published-charts/".length) : "";
      if (method === "DELETE" && /^[a-f0-9-]{36}$/i.test(publishedDeleteId)) {
        const result = await env.DB.prepare("DELETE FROM published_charts WHERE id = ? AND user_id = ?").bind(publishedDeleteId, session.user_id).run();
        if (!result.meta?.changes) return json({ error: "published_chart_not_found" }, 404, headers);
        return json({ ok: true }, 200, headers);
      }

      const userAdminMatch = path.match(/^\/api\/admin\/users\/([a-f0-9-]{36})$/i);
      if (userAdminMatch && method === "PATCH") {
        const targetId = userAdminMatch[1];
        if (targetId === session.user_id) return json({ error: "cannot_change_own_admin_account" }, 400, headers);
        const target = await env.DB.prepare("SELECT id, role FROM users WHERE id = ?").bind(targetId).first();
        if (!target || target.role === "admin") return json({ error: "user_not_found_or_protected" }, 404, headers);
        const body = await readBody(request, 4096);
        if (body.role !== "user" && body.role !== "banned") return json({ error: "invalid_role" }, 400, headers);
        await env.DB.prepare("UPDATE users SET role = ? WHERE id = ?").bind(body.role, targetId).run();
        if (body.role === "banned") {
          await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(targetId).run();
        }
        return json({ ok: true, role: body.role }, 200, headers);
      }

      return json({ error: "not_found" }, 404, headers);
    }

    if (method === "POST" && path === "/api/scores") {
      const body = await readBody(request, 24000);
      const result = body.result || {};
      const songKey = String(result.songKey || "").slice(0, 160);
      const songName = String(result.songName || "unknown chart").slice(0, 100);
      const score = Number(result.score), accuracy = Number(result.accuracy);
      if (!songKey || !Number.isFinite(score) || score < 0 || !Number.isFinite(accuracy) || accuracy < 0 || accuracy > 100) {
        return json({ error: "invalid_score" }, 400, headers);
      }
      const id = crypto.randomUUID(), now = new Date().toISOString();
      const safeResult = {
        songKey, songName, score: Math.round(score), accuracy: Number(accuracy.toFixed(2)),
        rank: String(result.rank || "F").slice(0, 4),
        maxCombo: Math.max(0, Math.round(Number(result.maxCombo) || 0)),
        totalJudged: Math.max(0, Math.round(Number(result.totalJudged) || 0)),
        judgements: result.judgements && typeof result.judgements === "object" ? result.judgements : {},
        date: String(result.date || now).slice(0, 40)
      };
      await env.DB.prepare(
        "INSERT INTO scores (id, user_id, song_key, score_json, created_at) VALUES (?, ?, ?, ?, ?)"
      ).bind(id, session.user_id, songKey, JSON.stringify(safeResult), now).run();
      const summary = await env.DB.prepare(
        "SELECT COUNT(*) AS plays, MAX(json_extract(score_json, '$.score')) AS best_score, MAX(json_extract(score_json, '$.accuracy')) AS best_accuracy FROM scores WHERE user_id = ? AND song_key = ?"
      ).bind(session.user_id, songKey).first();
      return json({ saved: true, plays: summary?.plays || 0, bestScore: summary?.best_score || 0, bestAccuracy: summary?.best_accuracy || 0 }, 201, headers);
    }

    if (method === "GET" && path === "/api/charts") {
      const result = await env.DB.prepare(
        "SELECT id, title, updated_at, created_at FROM charts WHERE user_id = ? ORDER BY updated_at DESC"
      ).bind(session.user_id).all();
      return json({ charts: result.results || [] }, 200, headers);
    }

    if (method === "POST" && path === "/api/charts") {
      const body = await readBody(request);
      const title = String(body.title || "untitled chart").trim().slice(0, 100) || "untitled chart";
      const document = JSON.stringify(body.document ?? {});
      if (encoder.encode(document).length > 900000) return json({ error: "chart_too_large" }, 413, headers);
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      await env.DB.prepare("INSERT INTO charts (id, user_id, title, document_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(id, session.user_id, title, document, now, now).run();
      await env.DB.prepare("INSERT INTO chart_revisions (id, chart_id, user_id, document_json, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind(crypto.randomUUID(), id, session.user_id, document, now).run();
      return json({ chart: { id, title, document: body.document ?? {}, created_at: now, updated_at: now } }, 201, headers);
    }

    const chartMatch = path.match(/^\/api\/charts\/([a-f0-9-]{36})(?:\/(revisions|audio))?$/i);
    if (chartMatch) {
      const chartId = chartMatch[1];
      const chart = await env.DB.prepare("SELECT id, user_id, title, document_json, created_at, updated_at FROM charts WHERE id = ? AND user_id = ?")
        .bind(chartId, session.user_id).first();
      if (!chart) return json({ error: "chart_not_found" }, 404, headers);

      if (chartMatch[2] === "audio") {
        if (!env.CHARTS_BUCKET) return json({ error: "r2_binding_missing" }, 503, headers);
        const key = `users/${session.user_id}/charts/${chartId}/audio`;
        if (method === "GET") {
          const object = await env.CHARTS_BUCKET.get(key);
          if (!object) return json({ error: "audio_not_found" }, 404, headers);
          const filename = object.customMetadata?.filename || "chart-audio";
          return new Response(object.body, {
            status: 200,
            headers: {
              ...headers,
              "content-type": object.httpMetadata?.contentType || "application/octet-stream",
              "content-length": String(object.size),
              "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(filename)}`,
              "cache-control": "private, no-store"
            }
          });
        }
        if (method === "PUT") {
          const contentLength = Number(request.headers.get("Content-Length") || 0);
          const maxAudioBytes = 25 * 1024 * 1024;
          if (contentLength > maxAudioBytes) return json({ error: "audio_too_large_max_25mb" }, 413, headers);
          const bytes = await request.arrayBuffer();
          if (!bytes.byteLength) return json({ error: "audio_empty" }, 400, headers);
          if (bytes.byteLength > maxAudioBytes) return json({ error: "audio_too_large_max_25mb" }, 413, headers);
          const contentType = request.headers.get("Content-Type") || "application/octet-stream";
          const filename = decodeURIComponent(request.headers.get("X-File-Name") || "chart-audio").replace(/[\\/\\r\\n]/g, "_").slice(0, 180);
          await env.CHARTS_BUCKET.put(key, bytes, {
            httpMetadata: { contentType },
            customMetadata: { filename }
          });
          return json({ ok: true, size: bytes.byteLength, filename }, 200, headers);
        }
        if (method === "DELETE") {
          await env.CHARTS_BUCKET.delete(key);
          return json({ ok: true }, 200, headers);
        }
      }

      if (chartMatch[2] === "revisions" && method === "GET") {
        const result = await env.DB.prepare("SELECT id, created_at FROM chart_revisions WHERE chart_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 50")
          .bind(chartId, session.user_id).all();
        return json({ revisions: result.results || [] }, 200, headers);
      }

      if (method === "GET") return json({ chart: { ...chart, document: JSON.parse(chart.document_json) } }, 200, headers);

      if (method === "PUT") {
        const body = await readBody(request);
        const title = String(body.title ?? chart.title).trim().slice(0, 100) || "untitled chart";
        const document = JSON.stringify(body.document ?? JSON.parse(chart.document_json));
        if (encoder.encode(document).length > 900000) return json({ error: "chart_too_large" }, 413, headers);
        const now = new Date().toISOString();
        await env.DB.prepare("UPDATE charts SET title = ?, document_json = ?, updated_at = ? WHERE id = ? AND user_id = ?")
          .bind(title, document, now, chartId, session.user_id).run();
        await env.DB.prepare("INSERT INTO chart_revisions (id, chart_id, user_id, document_json, created_at) VALUES (?, ?, ?, ?, ?)")
          .bind(crypto.randomUUID(), chartId, session.user_id, document, now).run();
        await env.DB.prepare("DELETE FROM chart_revisions WHERE chart_id = ? AND user_id = ? AND id NOT IN (SELECT id FROM chart_revisions WHERE chart_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 50)")
          .bind(chartId, session.user_id, chartId, session.user_id).run();
        return json({ ok: true, updated_at: now }, 200, headers);
      }

      if (method === "DELETE") {
        await env.DB.prepare("DELETE FROM chart_revisions WHERE chart_id = ? AND user_id = ?").bind(chartId, session.user_id).run();
        await env.DB.prepare("DELETE FROM charts WHERE id = ? AND user_id = ?").bind(chartId, session.user_id).run();
        return json({ ok: true }, 200, headers);
      }
    }

    return json({ error: "not_found" }, 404, headers);
  } catch (error) {
    console.error("chart-accounts request failed", { path, method, message: error?.message, stack: error?.stack });
    const message = error && error.message;
    if (message === "request_too_large") return json({ error: "request_too_large" }, 413, headers);
    if (message === "invalid_json") return json({ error: "invalid_json" }, 400, headers);
    return json({ error: "internal_error" }, 500, headers);
  }
}

export default {
  async fetch(request, env) {
    return handle(request, env);
  }
};
