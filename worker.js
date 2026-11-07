const OWNER = "SpeedyNotHere";
const REPO = "speedy.place";
const BRANCH = "main";
const ROOT = "community";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
  });
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  let diff = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) diff |= (a.charCodeAt(i % a.length) || 0) ^ (b.charCodeAt(i % b.length) || 0);
  return diff === 0;
}

function validSlug(value) {
  return typeof value === "string" && /^[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?$/.test(value);
}

function encodeBase64(value) {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

async function github(env, path, options = {}) {
  const response = await fetch("https://api.github.com" + path, {
    ...options,
    headers: {
      "Authorization": `Bearer ${env.GITHUB_TOKEN}`,
      "Accept": "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "speedy-place-page-manager",
      ...(options.headers || {})
    }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.message || `GitHub request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return data;
}

async function pageFiles(env, slug) {
  const prefix = `${ROOT}/${slug}/`;
  const tree = await github(env, `/repos/${OWNER}/${REPO}/git/trees/${BRANCH}?recursive=1`);
  return (tree.tree || []).filter(item => item.type === "blob" && item.path.startsWith(prefix));
}

async function writeFile(env, path, content, message) {
  let sha;
  try {
    const existing = await github(env, `/repos/${OWNER}/${REPO}/contents/${path}?ref=${BRANCH}`);
    sha = existing.sha;
  } catch (error) {
    if (error.status !== 404) throw error;
  }
  const body = { message, content: encodeBase64(content), branch: BRANCH };
  if (sha) body.sha = sha;
  return github(env, `/repos/${OWNER}/${REPO}/contents/${path}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
}


function decodeBase64Utf8(value) {
  const binary = atob(value.replace(/\\s/g, ""));
  const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

async function websiteApi(request, env) {
  if (!env.GITHUB_TOKEN || !env.SPEEDY_ADMIN_KEY) return json({ error: "website manager is not configured" }, 503);
  if (!safeEqual(request.headers.get("X-Admin-Key") || "", env.SPEEDY_ADMIN_KEY)) return json({ error: "unauthorized" }, 401);

  if (request.method === "GET") {
    const file = await github(env, `/repos/${OWNER}/${REPO}/contents/index.html?ref=${BRANCH}`);
    if (file.type !== "file" || !file.content) return json({ error: "homepage file could not be read" }, 502);
    return json({ html: decodeBase64Utf8(file.content) });
  }

  if (request.method === "PUT") {
    const body = await request.json().catch(() => null);
    if (!body || typeof body.html !== "string" || !body.html.trim()) return json({ error: "homepage HTML cannot be empty" }, 400);
    if (body.html.length > 500000) return json({ error: "homepage must be under 500 KB" }, 413);
    await writeFile(env, "index.html", body.html, "Update homepage from admin panel");
    return json({ success: true });
  }

  return json({ error: "method not allowed" }, 405);
}

async function pagesApi(request, env) {
  if (!env.GITHUB_TOKEN || !env.SPEEDY_ADMIN_KEY) return json({ error: "page manager is not configured" }, 503);
  if (!safeEqual(request.headers.get("X-Admin-Key") || "", env.SPEEDY_ADMIN_KEY)) return json({ error: "unauthorized" }, 401);

  const url = new URL(request.url);
  if (request.method === "GET") {
    const tree = await github(env, `/repos/${OWNER}/${REPO}/git/trees/${BRANCH}?recursive=1`);
    const slugs = [...new Set((tree.tree || [])
      .filter(item => item.type === "blob" && item.path.startsWith(ROOT + "/") && item.path.endsWith("/index.html"))
      .map(item => item.path.split("/")[1]).filter(validSlug))].sort();
    return json({ pages: slugs.map(slug => ({ slug, path: `/${ROOT}/${slug}/` })) });
  }

  const body = await request.json().catch(() => null);
  if (!body || !validSlug(body.slug)) return json({ error: "invalid page slug. use lowercase letters, numbers and hyphens." }, 400);
  const slug = body.slug;
  const prefix = `${ROOT}/${slug}/`;

  if (request.method === "POST" || request.method === "PUT") {
    const html = typeof body.html === "string" ? body.html : "";
    const css = typeof body.css === "string" ? body.css : "";
    const js = typeof body.js === "string" ? body.js : "";
    if (!html.trim()) return json({ error: "HTML content cannot be empty." }, 400);
    if (html.length + css.length + js.length > 500000) return json({ error: "page content must be under 500 KB total." }, 413);
    const existing = await pageFiles(env, slug);
    if (request.method === "POST" && existing.length) return json({ error: "that page already exists. use edit instead." }, 409);
    if (request.method === "PUT" && !existing.some(item => item.path === prefix + "index.html")) return json({ error: "page not found." }, 404);

    await writeFile(env, prefix + "index.html", html, `Publish page: ${slug}`);
    if (css.trim()) await writeFile(env, prefix + "style.css", css, `Update page styles: ${slug}`);
    else {
      const oldCss = existing.find(item => item.path === prefix + "style.css");
      if (oldCss) await github(env, `/repos/${OWNER}/${REPO}/contents/${oldCss.path}`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: `Remove page styles: ${slug}`, sha: oldCss.sha, branch: BRANCH }) });
    }
    if (js.trim()) await writeFile(env, prefix + "script.js", js, `Update page script: ${slug}`);
    else {
      const oldJs = existing.find(item => item.path === prefix + "script.js");
      if (oldJs) await github(env, `/repos/${OWNER}/${REPO}/contents/${oldJs.path}`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: `Remove page script: ${slug}`, sha: oldJs.sha, branch: BRANCH }) });
    }
    return json({ success: true, slug, path: `/${ROOT}/${slug}/` });
  }

  if (request.method === "DELETE") {
    const files = await pageFiles(env, slug);
    if (!files.length) return json({ error: "page not found." }, 404);
    for (const file of files) {
      await github(env, `/repos/${OWNER}/${REPO}/contents/${file.path}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: `Delete page: ${slug}`, sha: file.sha, branch: BRANCH })
      });
    }
    return json({ success: true, slug });
  }
  return json({ error: "method not allowed" }, 405);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/admin/website") {
      try {
        return await websiteApi(request, env);
      } catch (error) {
        return json({ error: error.message || "website manager error" }, 500);
      }
    }

    if (url.pathname === "/admin/pages") {
      if (request.method === "OPTIONS") return new Response(null, { status: 204 });
      try {
        return await pagesApi(request, env);
      } catch (error) {
        return json({ error: error.message || "page manager error" }, 500);
      }
    }

    // Static pages use index.html; normalize clean community URLs.
    if (/^\/community\/[a-z0-9-]+$/.test(url.pathname)) {
      url.pathname += "/";
      return env.ASSETS.fetch(new Request(url, request));
    }

    return env.ASSETS.fetch(request);
  }
};