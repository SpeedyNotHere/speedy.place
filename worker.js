const OWNER = "SpeedyNotHere";
const REPO = "speedy.place";
const BRANCH = "main";
const ROOT = "pages";
const LEGACY_ROOT = "community";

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

async function pageFiles(env, slug, root = ROOT) {
  const prefix = `${root}/${slug}/`;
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

async function notepadApi(request, env) {
  if (!env.PAGES_DB) return json({ error: "shared notepad database is not configured" }, 503);

  await env.PAGES_DB.prepare(`
    CREATE TABLE IF NOT EXISTS shared_notepad (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      content TEXT NOT NULL DEFAULT '',
      revision INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `).run();

  await env.PAGES_DB.prepare(`
    INSERT OR IGNORE INTO shared_notepad (id, content, revision)
    VALUES (1, '', 0)
  `).run();

  const readCurrent = async () => {
    return env.PAGES_DB.prepare(
      "SELECT content, revision, updated_at FROM shared_notepad WHERE id = 1"
    ).first();
  };

  if (request.method === "GET") {
    return json(await readCurrent());
  }

  if (request.method !== "PUT") return json({ error: "method not allowed" }, 405);

  const body = await request.json().catch(() => null);
  if (!body || typeof body.content !== "string" || !Number.isInteger(body.revision)) {
    return json({ error: "invalid notepad update" }, 400);
  }
  if (body.content.length > 5000) {
    return json({ error: "the shared notepad is limited to 5,000 characters" }, 413);
  }

  const result = await env.PAGES_DB.prepare(`
    UPDATE shared_notepad
    SET content = ?, revision = revision + 1, updated_at = CURRENT_TIMESTAMP
    WHERE id = 1 AND revision = ?
  `).bind(body.content, body.revision).run();

  const current = await readCurrent();
  if (!result.meta || result.meta.changes !== 1) {
    return json({ error: "the notepad changed elsewhere", ...current }, 409);
  }

  return json({ success: true, ...current });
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
    const pages = (tree.tree || []).filter(item => item.type === "blob" && item.path.endsWith("/index.html")).map(item => {
      const parts = item.path.split("/");
      if (parts.length !== 3 || ![ROOT, LEGACY_ROOT].includes(parts[0]) || !validSlug(parts[1])) return null;
      return { slug: parts[1], root: parts[0], path: parts[0] === ROOT ? "/" + parts[1] + "/" : "/" + LEGACY_ROOT + "/" + parts[1] + "/" };
    }).filter(Boolean).sort((a, b) => a.path.localeCompare(b.path));
    return json({ pages });
  }

  const body = await request.json().catch(() => null);
  if (!body || !validSlug(body.slug)) return json({ error: "invalid page slug. use lowercase letters, numbers and hyphens." }, 400);
  const slug = body.slug;
  const root = request.method === "POST" ? ROOT : (body.root || ROOT);
  if (![ROOT, LEGACY_ROOT].includes(root)) return json({ error: "invalid page location" }, 400);
  const prefix = `${root}/${slug}/`;

  if (request.method === "POST" || request.method === "PUT") {
    const html = typeof body.html === "string" ? body.html : "";
    const css = typeof body.css === "string" ? body.css : "";
    const js = typeof body.js === "string" ? body.js : "";
    if (!html.trim()) return json({ error: "HTML content cannot be empty." }, 400);
    if (html.length + css.length + js.length > 500000) return json({ error: "page content must be under 500 KB total." }, 413);
    const existing = await pageFiles(env, slug, root);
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
    return json({ success: true, slug, path: root === ROOT ? "/" + slug + "/" : "/" + LEGACY_ROOT + "/" + slug + "/" });
  }

  if (request.method === "DELETE") {
    const root = body.root || ROOT;
    if (![ROOT, LEGACY_ROOT].includes(root)) return json({ error: "invalid page location" }, 400);
    const files = await pageFiles(env, slug, root);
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


function decodeQuotedPrintable(value) {
  const normalized = value.replace(/=\r?\n/g, "");
  const bytes = [];
  for (let i = 0; i < normalized.length; i++) {
    if (normalized[i] === "=" && /^[0-9a-f]{2}$/i.test(normalized.slice(i + 1, i + 3))) {
      bytes.push(parseInt(normalized.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(...new TextEncoder().encode(normalized[i]));
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function decodeEmailPart(part) {
  const split = part.search(/\r?\n\r?\n/);
  if (split < 0) return "";
  const headers = part.slice(0, split);
  const body = part.slice(split).replace(/^\r?\n\r?\n/, "");
  const transfer = (headers.match(/content-transfer-encoding:\s*([^\r\n]+)/i) || [])[1]?.trim().toLowerCase();
  if (transfer === "base64") {
    try {
      const binary = atob(body.replace(/\s/g, ""));
      return new TextDecoder().decode(Uint8Array.from(binary, char => char.charCodeAt(0)));
    } catch { return ""; }
  }
  if (transfer === "quoted-printable") return decodeQuotedPrintable(body);
  return body;
}

async function extractEmailText(raw) {
  const source = await new Response(raw).text();
  const split = source.search(/\r?\n\r?\n/);
  if (split < 0) return "";
  const headers = source.slice(0, split);
  const body = source.slice(split).replace(/^\r?\n\r?\n/, "");
  const boundary = (headers.match(/content-type:[^\r\n]*boundary="?([^";\r\n]+)"?/i) || [])[1];
  if (boundary) {
    const parts = body.split("--" + boundary);
    for (const part of parts) {
      if (/content-type:\s*text\/plain/i.test(part)) return decodeEmailPart(part).trim();
    }
    for (const part of parts) {
      if (/content-type:\s*text\/html/i.test(part)) {
        return decodeEmailPart(part).replace(/<\/(p|div|br|li)>/gi, "\n").replace(/<[^>]*>/g, "").trim();
      }
    }
    return "";
  }
  if (/content-type:\s*text\/html/i.test(headers)) {
    return decodeEmailPart(source).replace(/<\/(p|div|br|li)>/gi, "\n").replace(/<[^>]*>/g, "").trim();
  }
  return decodeEmailPart(source).trim();
}

async function ensureMailTables(db) {
  await db.prepare("CREATE TABLE IF NOT EXISTS misheard_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT NOT NULL, subject TEXT NOT NULL DEFAULT '', body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'received', received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)").run();
  await db.prepare("ALTER TABLE misheard_messages ADD COLUMN error TEXT").run().catch(() => {});
  await db.prepare("CREATE TABLE IF NOT EXISTS mail_page_state (id INTEGER PRIMARY KEY CHECK (id = 1), elements TEXT NOT NULL DEFAULT '[]', html TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)").run();
  await db.prepare("ALTER TABLE mail_page_state ADD COLUMN html TEXT NOT NULL DEFAULT ''").run().catch(() => {});
  await db.prepare("CREATE TABLE IF NOT EXISTS mail_page_history (id INTEGER PRIMARY KEY AUTOINCREMENT, message_id INTEGER NOT NULL, revision INTEGER NOT NULL, elements TEXT NOT NULL, html TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)").run();
  await db.prepare("ALTER TABLE mail_page_history ADD COLUMN html TEXT NOT NULL DEFAULT ''").run().catch(() => {});
  await db.prepare("INSERT OR IGNORE INTO mail_page_state (id, elements, html, revision) VALUES (1, '[]', '', 0)").run();
  const state = await db.prepare("SELECT elements, html FROM mail_page_state WHERE id = 1").first();
  if (state && !state.html && state.elements) {
    const migrated = mailElementsToHtml(JSON.parse(state.elements));
    if (migrated) await db.prepare("UPDATE mail_page_state SET html = ? WHERE id = 1 AND html = ''").bind(migrated).run();
  }
}


function escapeMailHtml(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function sanitizeMailHtml(input) {
  const allowed = new Set(["h1","h2","h3","p","ul","ol","li","blockquote","strong","em","a","img","figure","figcaption","hr","br"]);
  const voidTags = new Set(["img","hr","br"]);
  const source = String(input || "").replace(/^\s*\`\`\`(?:html)?\s*/i, "").replace(/\s*\`\`\`\s*$/, "").slice(0, 20000);
  let output = "";
  let cursor = 0;
  const token = /<!--[\s\S]*?-->|<![^>]*>|<\/?[a-z][^>]*>/gi;
  for (const match of source.matchAll(token)) {
    output += escapeMailHtml(source.slice(cursor, match.index));
    cursor = match.index + match[0].length;
    const parsed = match[0].match(/^<\s*(\/)?\s*([a-z0-9]+)([^>]*)>$/i);
    if (!parsed) continue;
    const closing = !!parsed[1];
    const tag = parsed[2].toLowerCase();
    if (!allowed.has(tag)) continue;
    if (closing) {
      if (!voidTags.has(tag)) output += "</" + tag + ">";
      continue;
    }
    const getAttr = name => {
      const re = new RegExp("\\b" + name + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+))", "i");
      const found = parsed[3].match(re);
      return found && (found[1] || found[2] || found[3]);
    };
    let attrs = "";
    const href = getAttr("href");
    const src = getAttr("src");
    const alt = getAttr("alt");
    if (tag === "a" && href && /^https:\/\//i.test(href)) attrs += ' href="' + escapeMailHtml(href) + '" target="_blank" rel="noopener noreferrer"';
    if (tag === "img" && src && /^https:\/\//i.test(src)) attrs += ' src="' + escapeMailHtml(src) + '" alt="' + escapeMailHtml(alt || "") + '" loading="lazy"';
    if (tag === "img" && !src) continue;
    output += "<" + tag + attrs + ">";
  }
  return output + escapeMailHtml(source.slice(cursor));
}

function mailElementsToHtml(elements) {
  return (Array.isArray(elements) ? elements : []).map(item => {
    if (!item || typeof item !== "object") return "";
    if (item.type === "heading") return "<h1>" + escapeMailHtml(item.text || "") + "</h1>";
    if (item.type === "text") return "<p>" + escapeMailHtml(item.text || "") + "</p>";
    if (item.type === "image" && /^https:\/\//i.test(item.src || "")) return '<img src="' + escapeMailHtml(item.src) + '" alt="' + escapeMailHtml(item.alt || "") + '">';
    if (item.type === "link" && /^https:\/\//i.test(item.href || "")) return '<p><a href="' + escapeMailHtml(item.href) + '">' + escapeMailHtml(item.text || "") + "</a></p>";
    return "";
  }).join("\n");
}

function mailModelText(result) {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";
  if (typeof result.response === "string") return result.response;

  const choice = Array.isArray(result.choices) ? result.choices[0] : null;
  if (choice) {
    if (choice.message && typeof choice.message.content === "string") return choice.message.content;
    if (choice.message && Array.isArray(choice.message.content)) {
      return choice.message.content.map(part => typeof part === "string" ? part : (part && typeof part.text === "string" ? part.text : "")).join("");
    }
    if (typeof choice.text === "string") return choice.text;
  }
  if (typeof result.output_text === "string") return result.output_text;
  if (Array.isArray(result.content)) {
    return result.content.map(part => typeof part === "string" ? part : (part && typeof part.text === "string" ? part.text : "")).join("");
  }
  return "";
}

function parseMailPlan(result) {
  if (result && typeof result === "object" && Array.isArray(result.operations)) return result;
  let value = mailModelText(result);
  if (!value) {
    const keys = Object.keys(result || {});
    const choice = Array.isArray(result && result.choices) ? result.choices[0] : null;
    const choiceKeys = choice && typeof choice === "object" ? Object.keys(choice) : [];
    const messageKeys = choice && choice.message && typeof choice.message === "object" ? Object.keys(choice.message) : [];
    throw new Error("AI returned no generated text (keys: " + keys.join(",") + "; choice: " + choiceKeys.join(",") + "; message: " + messageKeys.join(",") + ")");
  }
  value = value.trim().replace(/^\`\`\`(?:json)?\s*/i, "").replace(/\s*\`\`\`$/, "");
  const first = value.indexOf("{");
  const last = value.lastIndexOf("}");
  if (first < 0 || last <= first) throw new Error("AI did not return a JSON object");
  const parsed = JSON.parse(value.slice(first, last + 1));
  if (Array.isArray(parsed.operations)) return parsed;
  if (Array.isArray(parsed.edits)) parsed.operations = parsed.edits;
  if (Array.isArray(parsed.changes)) parsed.operations = parsed.changes;
  if (Array.isArray(parsed.actions)) parsed.operations = parsed.actions;
  if (!Array.isArray(parsed.operations)) throw new Error("AI response had no operations array. Returned keys: " + Object.keys(parsed).join(", "));
  return parsed;
}

function safeMailElement(item, id) {
  if (!item || typeof item !== "object") return null;
  const attrs = item.attributes && typeof item.attributes === "object" ? item.attributes : {};
  const childText = Array.isArray(item.children)
    ? item.children.map(child => typeof child === "string" ? child : (child && typeof child.text === "string" ? child.text : "")).join("")
    : "";
  const tag = String(item.tag || "").toLowerCase();
  const text = typeof item.text === "string" ? item.text : (typeof attrs.text === "string" ? attrs.text : childText);
  const type = item.type || (["h1", "h2", "h3", "h4"].includes(tag) ? "heading" : (["p", "div", "span"].includes(tag) ? "text" : ""));
  if ((type === "heading" || type === "text") && typeof text === "string" && text.trim()) {
    return { id: id, type: type, text: text.slice(0, 2000) };
  }
  const src = item.src || attrs.src;
  const alt = item.alt || attrs.alt;
  if ((type === "image" || tag === "img") && typeof src === "string" && src.startsWith("https://")) {
    return { id: id, type: "image", src: src.slice(0, 2000), alt: String(alt || "").slice(0, 300) };
  }
  const href = item.href || attrs.href;
  if ((type === "link" || tag === "a") && typeof href === "string" && href.startsWith("https://") && typeof text === "string") {
    return { id: id, type: "link", href: href.slice(0, 2000), text: text.slice(0, 500) };
  }
  return null;
}

async function processMailEmail(env, id, subject, body) {
  if (!env.AI) throw new Error("Workers AI binding is missing");
  const db = env.PAGES_DB;
  const state = await db.prepare("SELECT html, revision FROM mail_page_state WHERE id = 1").first();
  const currentHtml = state && state.html ? state.html : "";

  const system = "You edit an existing webpage, you do NOT regenerate it. Deliberately mishear the email request in a funny, surprising, harmless way. Return ONLY valid JSON in this exact shape: {\"operations\":[{\"find\":\"exact existing HTML/CSS/JS text to locate\",\"replace\":\"replacement text\"}]}. Each operation replaces the first exact occurrence of find with replace. Make the smallest possible edits: preserve all unrelated content, existing layout, styles, scripts, and functionality. Do not return the full document. Do not use markdown fences or explanations. If the page is empty, return {\"new_html\":\"complete standalone HTML document\"} instead. Keep changes harmless.";
  const aiStartedAt = Date.now();
  let result;
  try {
    result = await env.AI.run("@cf/qwen/qwen3.8-27b", {
      messages: [{ role: "system", content: system }, { role: "user", content: JSON.stringify({ existing_page_html: currentHtml, email_subject: subject, email_body: body }) }],
      max_completion_tokens: 2048,
      chat_template_kwargs: { enable_thinking: false },
      temperature: 0.3
    });
  } catch (error) {
    console.error("Mail Workers AI request failed:", JSON.stringify({
      elapsedMs: Date.now() - aiStartedAt,
      name: error && error.name,
      message: error && error.message,
      code: error && error.code,
      stack: error && error.stack
    }));
    throw error;
  }
  const rawGenerated = mailModelText(result);
  const generated = rawGenerated.trim().replace(/^\x60\x60\x60(?:json)?\s*/i, "").replace(/\s*\x60\x60\x60$/, "");
  if (!generated) {
    console.error("Mail AI returned no webpage edits. Result:", JSON.stringify(result).slice(0, 8000));
    console.error("Mail AI response metadata:", JSON.stringify({ resultType: typeof result, resultKeys: result && typeof result === "object" ? Object.keys(result) : [], choice: result && result.choices && result.choices[0] ? { keys: Object.keys(result.choices[0]), finish_reason: result.choices[0].finish_reason, messageKeys: result.choices[0].message && typeof result.choices[0].message === "object" ? Object.keys(result.choices[0].message) : [] } : null, usage: result && result.usage, extractedLength: rawGenerated.length }));
    throw new Error("AI returned no webpage edits");
  }
  let edit;
  try { edit = JSON.parse(generated); } catch { throw new Error("AI returned invalid edit JSON"); }
  let html = currentHtml;
  if (typeof edit.new_html === "string" && !currentHtml) {
    html = edit.new_html;
  } else {
    if (!Array.isArray(edit.operations) || edit.operations.length < 1 || edit.operations.length > 20) throw new Error("AI returned no valid page edit operations");
    for (const operation of edit.operations) {
      if (!operation || typeof operation.find !== "string" || !operation.find || typeof operation.replace !== "string" || operation.find.length > 10000 || operation.replace.length > 10000) throw new Error("AI returned an invalid page edit operation");
      const at = html.indexOf(operation.find);
      if (at === -1) throw new Error("Could not apply page edit: target text was not found");
      html = html.slice(0, at) + operation.replace + html.slice(at + operation.find.length);
    }
  }
  if (!html || html.length > 20000) throw new Error("Updated webpage is empty or too large");
  if (!/<html[\s>]/i.test(html) || !/<body[\s>]/i.test(html)) throw new Error("Updated webpage is not a complete HTML document");
  html = html.slice(0, 20000);

  const revision = (state ? state.revision : 0) + 1;
  const saved = await db.prepare("UPDATE mail_page_state SET html = ?, revision = ?, updated_at = CURRENT_TIMESTAMP WHERE id = 1 AND revision = ?").bind(html, revision, state ? state.revision : 0).run();
  if (!saved.meta || saved.meta.changes !== 1) throw new Error("Page changed during email processing");

  await db.prepare("INSERT INTO mail_page_history (message_id, revision, elements, html, note) VALUES (?, ?, '[]', ?, ?)").bind(id, revision, html, "updated webpage content").run();
  await db.prepare("UPDATE misheard_messages SET status = 'processed', error = NULL WHERE id = ?").bind(id).run();
}

async function receiveMisheardEmail(message, env) {
  if (!env.PAGES_DB) { message.setReject("Email processor is not configured"); return; }
  if (message.to.toLowerCase() !== "here@speedy.place") { message.setReject("Unknown recipient"); return; }
  if (message.rawSize > 20 * 1024) { message.setReject("Message too large"); return; }
  const auth = message.headers.get("authentication-results") || "";
  if (!/^mx\.cloudflare\.net\s*;/i.test(auth) || !/\bdmarc=pass\b/i.test(auth)) {
    message.setReject("Email authentication failed");
    return;
  }
  const body = await extractEmailText(message.raw);
  if (!body || body.length > 5000) { message.setReject("Email must contain 1-5000 characters of text"); return; }
  await ensureMailTables(env.PAGES_DB);
  const subject = (message.headers.get("subject") || "").slice(0, 200);
  const inserted = await env.PAGES_DB.prepare("INSERT INTO misheard_messages (sender, subject, body) VALUES (?, ?, ?)").bind(message.from.toLowerCase(), subject, body).run();
  const id = inserted.meta && inserted.meta.last_row_id;
  if (!id) throw new Error("Could not save email");
  await env.PAGES_DB.prepare("UPDATE misheard_messages SET status = 'processing', error = NULL WHERE id = ?").bind(id).run();
  try {
    await processMailEmail(env, id, subject, body);
  } catch (error) {
    console.error("Mail AI processing failed:", error);
    const detail = String(error && error.message ? error.message : error).slice(0, 500);
    await env.PAGES_DB.prepare("UPDATE misheard_messages SET status = 'failed', error = ? WHERE id = ?").bind(detail, id).run();
  }
}
async function mailApi(request, env) {
  if (!env.PAGES_DB) return json({ error: "mail database is not configured" }, 503);
  await ensureMailTables(env.PAGES_DB);
  if (new URL(request.url).pathname === "/api/mail/history") {
    const history = await env.PAGES_DB.prepare("SELECT id, message_id, revision, note, created_at FROM mail_page_history ORDER BY revision DESC LIMIT 30").all();
    return json({ history: history.results || [] });
  }
  if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
  const state = await env.PAGES_DB.prepare("SELECT html, revision, updated_at FROM mail_page_state WHERE id = 1").first();
  const latest = await env.PAGES_DB.prepare("SELECT status, error, received_at FROM misheard_messages ORDER BY id DESC LIMIT 1").first();
  return json({ html: state && state.html ? state.html : "", revision: state ? state.revision : 0, updated_at: state ? state.updated_at : null, latest_email: latest || null });
}

export default {
  async email(message, env) {
    try {
      await receiveMisheardEmail(message, env);
    } catch (error) {
      console.error("Misheard email processing failed:", error);
      message.setReject("Email could not be processed");
    }
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/mail") return Response.redirect(new URL("/mail/", url), 301);

    if (url.pathname === "/api/mail" || url.pathname === "/api/mail/history") {
      try { return await mailApi(request, env); }
      catch (error) { return json({ error: error.message || "mail page error" }, 500); }
    }

    if (url.pathname === "/api/notepad") {
      try {
        return await notepadApi(request, env);
      } catch (error) {
        return json({ error: error.message || "notepad error" }, 500);
      }
    }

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

    // Root-level slugs are stored under /pages/ to avoid colliding with site files.
    const reserved = new Set(["admin", "human", "ai", "community", "pages", "mail"]);
    const match = url.pathname.match(/^\/([a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?)(\/.*)?$/);
    if (match && !reserved.has(match[1])) {
      url.pathname = "/pages/" + match[1] + (match[2] || "/");
      return env.ASSETS.fetch(new Request(url, request));
    }

    // Keep older /community/<slug>/ pages working.
    if (/^\/community\/[a-z0-9-]+$/.test(url.pathname)) {
      url.pathname += "/";
      return env.ASSETS.fetch(new Request(url, request));
    }

    return env.ASSETS.fetch(request);
  }
};