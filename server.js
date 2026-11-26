"use strict";

const http = require("node:http");
const { randomBytes } = require("node:crypto");
const { readFile } = require("node:fs/promises");
const path = require("node:path");

const ROOT = __dirname;
const HOST = process.env.HOST || "0.0.0.0";
const PORT = Number(process.env.PORT || 4173);
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || "";
const MASTER_EMAIL = (process.env.MASTER_EMAIL || "").trim().toLowerCase();
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "";
const SESSION_IDLE_TIMEOUT = 8 * 60 * 60 * 1000;
const MAX_ACTIVE_SESSIONS = 500;
const activeSessions = new Map();
const STATIC_FILES = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]]
]);

function send(response, status, body, contentType, headOnly = false) {
  response.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Content-Security-Policy": "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'"
  });
  response.end(headOnly ? undefined : body);
}

function sendJson(response, status, payload) {
  send(response, status, JSON.stringify(payload), "application/json; charset=utf-8");
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;

    request.on("data", (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        const error = new Error("El cuerpo de la solicitud supera el límite permitido.");
        error.statusCode = 413;
        reject(error);
        return;
      }
      chunks.push(chunk);
    });

    request.on("end", () => {
      if (tooLarge) return;
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("El cuerpo JSON debe ser un objeto.");
        }
        resolve(parsed);
      } catch {
        const error = new Error("El cuerpo debe contener JSON válido.");
        error.statusCode = 400;
        reject(error);
      }
    });

    request.on("error", reject);
  });
}

function supabaseConfigured() {
  return Boolean(
    SUPABASE_URL &&
    !SUPABASE_URL.includes("YOUR_PROJECT_REF") &&
    SUPABASE_ANON_KEY &&
    !SUPABASE_ANON_KEY.startsWith("YOUR_")
  );
}

function masterEmailConfigured() {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(MASTER_EMAIL);
}

function isMasterEmail(email) {
  return masterEmailConfigured() &&
    typeof email === "string" &&
    email.trim().toLowerCase() === MASTER_EMAIL;
}

function masterAuthConfigured() {
  return supabaseConfigured() && masterEmailConfigured();
}

function geminiConfigured() {
  return Boolean(
    GEMINI_API_KEY &&
    !GEMINI_API_KEY.startsWith("YOUR_") &&
    GEMINI_MODEL &&
    !GEMINI_MODEL.startsWith("YOUR_")
  );
}

function isSameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === request.headers.host;
  } catch {
    return false;
  }
}

function getSessionId(request) {
  const authorization = request.headers.authorization || "";
  const match = authorization.match(/^Bearer ([A-Za-z0-9_-]{43})$/);
  return match ? match[1] : null;
}

async function callSupabase(pathname, { method = "GET", accessToken, body, prefer } = {}) {
  if (!supabaseConfigured()) {
    throw Object.assign(new Error("Configura Supabase."), { statusCode: 503 });
  }
  const headers = { apikey: SUPABASE_ANON_KEY };
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (prefer) headers.Prefer = prefer;

  let upstream;
  try {
    upstream = await fetch(`${SUPABASE_URL}${pathname}`, {
      method,
      headers,
      signal: AbortSignal.timeout(15_000),
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
  } catch (error) {
    throw Object.assign(new Error("No se pudo conectar con Supabase."), { statusCode: 502, cause: error });
  }

  const text = await upstream.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      throw Object.assign(new Error("Supabase devolvió una respuesta inválida."), { statusCode: 502 });
    }
  }
  if (!upstream.ok) {
    const message = payload?.msg || payload?.message || payload?.error_description || "La solicitud a Supabase no se pudo completar.";
    throw Object.assign(new Error(message), { statusCode: upstream.status });
  }
  return { payload, status: upstream.status };
}

function createSession(authPayload) {
  if (!authPayload?.access_token || !authPayload?.refresh_token || !authPayload.user?.id) {
    return null;
  }
  const now = Date.now();
  const session = {
    accessToken: authPayload.access_token,
    refreshToken: authPayload.refresh_token,
    tokenExpiresAt: now + (Number(authPayload.expires_in) || 3600) * 1000,
    expiresAt: now + SESSION_IDLE_TIMEOUT,
    user: { id: authPayload.user.id, email: authPayload.user.email || "" }
  };
  for (const [id, activeSession] of activeSessions) {
    if (activeSession.expiresAt <= now) activeSessions.delete(id);
  }
  if (activeSessions.size >= MAX_ACTIVE_SESSIONS) {
    throw Object.assign(new Error("Hay demasiadas sesiones activas. Inténtalo más tarde."), { statusCode: 503 });
  }
  const sessionId = randomBytes(32).toString("base64url");
  activeSessions.set(sessionId, session);
  return { session, sessionId };
}

async function getSession(request) {
  const sessionId = getSessionId(request);
  const session = sessionId ? activeSessions.get(sessionId) : null;
  if (!session || !isMasterEmail(session.user.email)) {
    if (sessionId) activeSessions.delete(sessionId);
    return null;
  }
  if (session.expiresAt <= Date.now()) {
    activeSessions.delete(sessionId);
    return null;
  }

  if (session.tokenExpiresAt <= Date.now() + 60_000) {
    try {
      const { payload } = await callSupabase("/auth/v1/token?grant_type=refresh_token", {
        method: "POST",
        body: { refresh_token: session.refreshToken }
      });
      if (!payload?.access_token || !payload?.refresh_token) {
        throw Object.assign(new Error("La sesión de Supabase ha caducado."), { statusCode: 401 });
      }
      session.accessToken = payload.access_token;
      session.refreshToken = payload.refresh_token;
      session.tokenExpiresAt = Date.now() + (Number(payload.expires_in) || 3600) * 1000;
      session.user = { id: payload.user?.id || session.user.id, email: payload.user?.email || session.user.email };
    } catch (error) {
      if (error.statusCode === 400 || error.statusCode === 401) {
        activeSessions.delete(sessionId);
        return null;
      }
      throw error;
    }
  }
  if (!isMasterEmail(session.user.email)) {
    activeSessions.delete(sessionId);
    return null;
  }
  session.expiresAt = Date.now() + SESSION_IDLE_TIMEOUT;
  return session;
}

async function readRequestBody(request, response) {
  const contentType = request.headers["content-type"]?.split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json") {
    sendJson(response, 415, { error: "El tipo de contenido debe ser application/json." });
    request.resume();
    return null;
  }
  if (Number(request.headers["content-length"]) > MAX_BODY_BYTES) {
    sendJson(response, 413, { error: "La solicitud supera el límite permitido." });
    request.resume();
    return null;
  }
  try {
    return await readJsonBody(request);
  } catch (error) {
    sendJson(response, error.statusCode || 400, { error: error.message || "No se pudo leer la solicitud." });
    return null;
  }
}

async function handleAuth(request, response, pathname) {
  if (pathname === "/api/auth/session") {
    if (request.method !== "GET") {
      sendJson(response, 405, { error: "Este endpoint solo acepta solicitudes GET." });
      return;
    }
    if (!masterAuthConfigured()) {
      sendJson(response, 503, { error: "Configura Supabase y MASTER_EMAIL para activar la cuenta maestra." });
      return;
    }
    const session = await getSession(request);
    sendJson(response, 200, { user: session?.user || null });
    return;
  }

  if (pathname === "/api/auth/callback") {
    if (request.method !== "POST" || !isSameOrigin(request)) {
      sendJson(response, request.method === "POST" ? 403 : 405, { error: "No se pudo completar la verificación de cuenta." });
      request.resume();
      return;
    }
    if (!masterAuthConfigured()) {
      sendJson(response, 503, { error: "Configura Supabase y MASTER_EMAIL." });
      request.resume();
      return;
    }
    const body = await readRequestBody(request, response);
    if (!body) return;
    if (typeof body.access_token !== "string" || body.access_token.length > 8192 ||
      typeof body.refresh_token !== "string" || body.refresh_token.length > 8192) {
      sendJson(response, 400, { error: "El enlace de confirmación no contiene una sesión válida." });
      return;
    }
    try {
      const { payload: user } = await callSupabase("/auth/v1/user", { accessToken: body.access_token });
      if (!isMasterEmail(user?.email)) {
        sendJson(response, 403, { error: "Esta cuenta no está autorizada para acceder a Aether." });
        return;
      }
      const created = createSession({
        access_token: body.access_token,
        refresh_token: body.refresh_token,
        expires_in: Number(body.expires_in) || 3600,
        user
      });
      if (!created) throw new Error("Supabase no devolvió una cuenta válida.");
      sendJson(response, 200, { user: created.session.user, sessionToken: created.sessionId });
    } catch (error) {
      sendJson(response, error.statusCode || 401, { error: error.message || "No se pudo verificar la cuenta." });
    }
    return;
  }

  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Este endpoint solo acepta solicitudes POST." });
    return;
  }
  if (!isSameOrigin(request)) {
    sendJson(response, 403, { error: "Origen de solicitud no permitido." });
    request.resume();
    return;
  }
  if (pathname === "/api/auth/signup") {
    sendJson(response, 403, { error: "El registro está desactivado. Solo puede acceder la cuenta maestra autorizada." });
    request.resume();
    return;
  }
  if (pathname !== "/api/auth/login" && pathname !== "/api/auth/logout") {
    sendJson(response, 404, { error: "No se encontró la ruta de autenticación." });
    request.resume();
    return;
  }
  if (!supabaseConfigured()) {
    sendJson(response, 503, { error: "Configura Supabase para activar las cuentas." });
    request.resume();
    return;
  }

  if (pathname === "/api/auth/logout") {
    const sessionId = getSessionId(request);
    const session = await getSession(request);
    let warning = "";
    if (session) {
      try {
        await callSupabase("/auth/v1/logout", { method: "POST", accessToken: session.accessToken });
      } catch (error) {
        console.error("No se pudo cerrar la sesión remota de Supabase.", error);
        warning = "La sesión local se cerró, pero Supabase no confirmó la revocación remota.";
      }
    }
    if (sessionId) activeSessions.delete(sessionId);
    sendJson(response, 200, { ok: true, ...(warning ? { warning } : {}) });
    return;
  }

  const body = await readRequestBody(request, response);
  if (!body) return;
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body?.password === "string" ? body.password : "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 || password.length < 8 || password.length > 256) {
    sendJson(response, 400, { error: "Introduce un correo válido y una contraseña de entre 8 y 256 caracteres." });
    return;
  }
  if (pathname === "/api/auth/login" && !masterAuthConfigured()) {
    sendJson(response, 503, { error: "Configura Supabase y MASTER_EMAIL para activar la cuenta maestra." });
    return;
  }
  if (pathname === "/api/auth/login" && !isMasterEmail(email)) {
    sendJson(response, 403, { error: "Esta cuenta no está autorizada para acceder a Aether." });
    return;
  }

  try {
    const { payload } = await callSupabase(
      "/auth/v1/token?grant_type=password",
      { method: "POST", body: { email, password } }
    );
    const created = createSession(payload);
    if (!created || !isMasterEmail(created.session.user.email)) {
      if (created) activeSessions.delete(created.sessionId);
      sendJson(response, 502, { error: "Supabase no devolvió una sesión válida." });
      return;
    }
    sendJson(response, 200, { user: created.session.user, sessionToken: created.sessionId });
  } catch (error) {
    sendJson(response, error.statusCode || 502, { error: error.message || "No se pudo autenticar la cuenta." });
  }
}

function validMessages(messages) {
  return Array.isArray(messages) &&
    messages.length > 0 &&
    messages.length <= 40 &&
    messages.every((message) =>
      message &&
      (message.role === "user" || message.role === "assistant") &&
      typeof message.content === "string" &&
      message.content.length <= 100000 &&
      (message.role !== "user" || message.content.length <= 12000) &&
      (message.files === undefined ||
        (Array.isArray(message.files) && message.files.length <= 10 &&
          message.files.every((file) => typeof file === "string" && file.length <= 255)))
    ) &&
    messages.reduce((size, message) => size + message.content.length, 0) <= 250000 &&
    messages.at(-1).role === "user";
}

async function handleChat(request, response) {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Este endpoint solo acepta solicitudes POST." });
    return;
  }
  if (!isSameOrigin(request)) {
    sendJson(response, 403, { error: "Origen de solicitud no permitido." });
    request.resume();
    return;
  }
  if (!geminiConfigured()) {
    sendJson(response, 503, { error: "Configura GEMINI_API_KEY y GEMINI_MODEL." });
    request.resume();
    return;
  }
  const session = await getSession(request);
  if (!session) {
    sendJson(response, 401, { error: "Inicia sesión para conversar." });
    request.resume();
    return;
  }

  const body = await readRequestBody(request, response);
  if (!body) return;
  if (!validMessages(body.messages)) {
    sendJson(response, 400, { error: "El historial del chat no es válido o supera el límite permitido." });
    return;
  }

  const recentMessages = body.messages.slice(-30);
  while (recentMessages[0]?.role === "assistant") recentMessages.shift();
  const messages = [];
  for (const message of recentMessages) {
    const content = message.files?.length
      ? `${message.content}\n\n[Archivos adjuntos: ${message.files.join(", ")}. Sus contenidos no se han enviado.]`
      : message.content;
    const previous = messages.at(-1);
    if (previous?.role === message.role) previous.content += `\n\n${content}`;
    else messages.push({ role: message.role, content });
  }
  let upstream;
  try {
    upstream = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent`, {
      method: "POST",
      headers: {
        "x-goog-api-key": GEMINI_API_KEY,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: "Eres Aether, un asistente útil, honesto y profesional. Responde en el idioma del usuario. Si no sabes algo, dilo claramente." }]
        },
        contents: messages.map((message) => ({
          role: message.role === "assistant" ? "model" : "user",
          parts: [{ text: message.content }]
        })),
        generationConfig: { maxOutputTokens: 2048 }
      }),
      signal: AbortSignal.timeout(90_000)
    });
  } catch (error) {
    console.error("No se pudo conectar con Gemini.", error);
    sendJson(response, 502, { error: "No se pudo conectar con el proveedor de IA." });
    return;
  }

  let result;
  try {
    result = await upstream.json();
  } catch {
    sendJson(response, 502, { error: "El proveedor de IA devolvió una respuesta inválida." });
    return;
  }
  if (!upstream.ok) {
    console.error("Gemini respondió con un error.", { status: upstream.status, statusText: upstream.statusText });
    sendJson(response, upstream.status === 429 ? 429 : 502, {
      error: upstream.status === 429
        ? "Se alcanzó el límite temporal del proveedor de IA. Inténtalo de nuevo más tarde."
        : "El proveedor de IA no pudo completar la solicitud. Revisa la clave, el modelo y la configuración."
    });
    return;
  }

  const reply = result?.candidates?.[0]?.content?.parts
    ?.filter((part) => typeof part.text === "string")
    .map((part) => part.text)
    .join("\n") || "";
  if (!reply) {
    sendJson(response, 502, { error: "El proveedor de IA no devolvió texto." });
    return;
  }
  sendJson(response, 200, { reply });
}

async function authenticatedSession(request, response) {
  if (!supabaseConfigured()) {
    sendJson(response, 503, { error: "Configura Supabase para usar el historial en la nube." });
    return null;
  }
  const session = await getSession(request);
  if (!session) sendJson(response, 401, { error: "Inicia sesión para acceder a tus conversaciones." });
  return session;
}

function validConversation(conversation) {
  return conversation &&
    typeof conversation.id === "string" &&
    conversation.id.length <= 128 &&
    typeof conversation.title === "string" &&
    conversation.title.length <= 200 &&
    Array.isArray(conversation.messages) &&
    conversation.messages.length <= 100 &&
    conversation.messages.every((message) =>
      message &&
      (message.role === "user" || message.role === "assistant") &&
      typeof message.content === "string" &&
      message.content.length <= 100000 &&
      (message.role !== "user" || message.content.length <= 12000) &&
      (message.files === undefined ||
        (Array.isArray(message.files) && message.files.length <= 10 &&
          message.files.every((file) => typeof file === "string" && file.length <= 255)))
    ) &&
    conversation.messages.reduce((size, message) => size + message.content.length, 0) <= 400000;
}

async function handleConversations(request, response, pathname) {
  if (!["GET", "PUT", "DELETE"].includes(request.method)) {
    sendJson(response, 405, { error: "Método no permitido para las conversaciones." });
    return;
  }
  if (request.method !== "GET" && !isSameOrigin(request)) {
    sendJson(response, 403, { error: "Origen de solicitud no permitido." });
    request.resume();
    return;
  }
  const session = await authenticatedSession(request, response);
  if (!session) return;

  if (request.method === "GET" && pathname === "/api/conversations") {
    try {
      const { payload } = await callSupabase(
        "/rest/v1/conversations?select=id,title,messages,updated_at&order=updated_at.desc&limit=500",
        { accessToken: session.accessToken }
      );
      sendJson(response, 200, payload);
    } catch (error) {
      sendJson(response, error.statusCode || 502, { error: error.message || "No se pudo cargar el historial en la nube." });
    }
    return;
  }

  if (request.method === "PUT" && pathname === "/api/conversations") {
    const body = await readRequestBody(request, response);
    if (!body) return;
    if (!Array.isArray(body.conversations) || body.conversations.length > 500 ||
      !body.conversations.every(validConversation)) {
      sendJson(response, 400, { error: "La lista de conversaciones no es válida o supera el límite de 500." });
      return;
    }
    const rows = body.conversations.map((conversation) => ({
      id: conversation.id,
      user_id: session.user.id,
      title: conversation.title,
      messages: conversation.messages,
      updated_at: Number.isFinite(Date.parse(conversation.updated_at))
        ? new Date(conversation.updated_at).toISOString()
        : new Date().toISOString()
    }));
    try {
      await callSupabase("/rest/v1/conversations?on_conflict=id", {
        method: "POST",
        accessToken: session.accessToken,
        body: rows,
        prefer: "resolution=merge-duplicates,return=minimal"
      });
      sendJson(response, 200, { ok: true });
    } catch (error) {
      sendJson(response, error.statusCode || 502, { error: error.message || "No se pudo guardar el historial en la nube." });
    }
    return;
  }

  if (request.method === "DELETE") {
    const id = pathname === "/api/conversations"
      ? null
      : decodeURIComponent(pathname.slice("/api/conversations/".length));
    const filters = [
      id ? `id=eq.${encodeURIComponent(id)}` : null,
      `user_id=eq.${encodeURIComponent(session.user.id)}`
    ].filter(Boolean).join("&");
    try {
      await callSupabase(`/rest/v1/conversations?${filters}`, {
        method: "DELETE",
        accessToken: session.accessToken,
        prefer: "return=minimal"
      });
      sendJson(response, 200, { ok: true });
    } catch (error) {
      sendJson(response, error.statusCode || 502, { error: error.message || "No se pudieron borrar las conversaciones." });
    }
    return;
  }

  sendJson(response, 404, { error: "No se encontró la ruta de conversaciones." });
}

async function handleRequest(request, response) {
  const pathname = new URL(request.url, "http://localhost").pathname;
  const hasLegacySessionCookie = (request.headers.cookie || "").split(";")
    .some((part) => part.trim().startsWith("aether_session="));
  if (hasLegacySessionCookie) {
    const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
    response.setHeader("Set-Cookie", `aether_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`);
  }
  if (pathname === "/api/config" && request.method === "GET") {
    sendJson(response, 200, {
      authConfigured: masterAuthConfigured(),
      cloudConfigured: masterAuthConfigured(),
      aiConfigured: geminiConfigured()
    });
    return;
  }
  if (pathname.startsWith("/api/auth/")) {
    await handleAuth(request, response, pathname);
    return;
  }
  if (pathname === "/api/chat") {
    await handleChat(request, response);
    return;
  }
  if (pathname === "/api/conversations" || pathname.startsWith("/api/conversations/")) {
    await handleConversations(request, response, pathname);
    return;
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    sendJson(response, 405, { error: "Método no permitido." });
    return;
  }

  const file = STATIC_FILES.get(pathname);
  if (!file) {
    sendJson(response, 404, { error: "No se encontró el recurso solicitado." });
    return;
  }

  try {
    const body = await readFile(path.join(ROOT, file[0]));
    send(response, 200, body, file[1], request.method === "HEAD");
  } catch (error) {
    console.error("No se pudo servir el recurso estático.", error);
    sendJson(response, 500, { error: "No se pudo servir la aplicación." });
  }
}

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error("PORT debe ser un puerto válido entre 1 y 65535.");
  process.exitCode = 1;
} else {
  const server = http.createServer((request, response) => {
    handleRequest(request, response).catch((error) => {
      console.error("Error inesperado en el servidor.", error);
      if (!response.headersSent) {
        const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
        const message = status === 500 ? "Error interno del servidor." : error.message;
        sendJson(response, status, { error: message });
      }
      else response.destroy(error);
    });
  });
  server.listen(PORT, HOST, () => {
    console.log(`Aether disponible en http://${HOST}:${PORT}`);
  });
}
