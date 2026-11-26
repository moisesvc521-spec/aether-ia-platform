"use strict";

const form = document.querySelector("#chat-form");
const promptInput = document.querySelector("#prompt");
const sendButton = document.querySelector("#send-button");
const welcomeView = document.querySelector("#welcome-view");
const messageList = document.querySelector("#message-list");
const conversationList = document.querySelector("#conversation-list");
const emptyHistory = document.querySelector("#empty-history");
const attachmentsEl = document.querySelector("#attachments");
const fileInput = document.querySelector("#file-input");
const toastRegion = document.querySelector("#toast-region");
const accountModal = document.querySelector("#account-modal");
const settingsModal = document.querySelector("#settings-modal");
const sidebar = document.querySelector("#sidebar");
const sidebarScrim = document.querySelector("#sidebar-scrim");
const chatArea = document.querySelector(".chat-area");
let conversations = [];
let activeConversationId = null;
let selectedFiles = [];
const pendingResponses = new Set();
let currentFilter = "";
let searchOpen = false;
let currentUser = null;
let sessionToken = null;
let serverConfig = { authConfigured: false, cloudConfigured: false, aiConfigured: false };
let cloudSyncTimer = null;
let cloudOperationQueue = Promise.resolve();

function icon(name) {
  return `<svg class="icon" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
}

function showToast(message, type = "") {
  const toast = document.createElement("div");
  toast.className = `toast ${type}`.trim();
  toast.textContent = message;
  toastRegion.append(toast);
  window.setTimeout(() => toast.remove(), 3400);
}

function clearLegacyBrowserData() {
  try {
    localStorage.removeItem("aether.conversations.v1");
    localStorage.removeItem("aether.theme");
  } catch (error) {
    console.error("Could not clear legacy browser data.", error);
    showToast("No se pudo borrar el historial local anterior de este navegador.", "error");
  }
}

function reportCloudError(error, message = "No se pudo sincronizar el historial en la nube.") {
  console.error(message, error);
  showToast(error.message || message, "error");
}

function queueCloudOperation(operation) {
  const result = cloudOperationQueue.then(operation, operation);
  cloudOperationQueue = result.catch(() => {});
  return result;
}

function timestamp(value) {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function scheduleCloudSync() {
  if (!currentUser || !serverConfig.cloudConfigured) return;
  window.clearTimeout(cloudSyncTimer);
  cloudSyncTimer = window.setTimeout(() => {
    queueCloudOperation(() => uploadConversations())
      .catch((error) => reportCloudError(error));
  }, 600);
}

function saveConversations() {
  scheduleCloudSync();
  return true;
}

async function apiRequest(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (sessionToken) headers.Authorization = `Bearer ${sessionToken}`;
  const response = await fetch(path, {
    ...options,
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) })
  });
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error("El servidor devolvió una respuesta inválida.");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("El servidor devolvió una respuesta sin el formato esperado.");
  }
  if (!response.ok) {
    if (response.status === 401 && sessionToken) {
      sessionToken = null;
      currentUser = null;
      conversations = [];
      activeConversationId = null;
      renderHistory();
      renderConversation();
      updateAccountUi();
      showToast("La sesión temporal terminó. Inicia sesión de nuevo.", "error");
    }
    throw new Error(payload.error || `La solicitud falló con el estado ${response.status}.`);
  }
  return payload;
}

async function uploadConversations() {
  if (!currentUser || !serverConfig.cloudConfigured) return;
  if (conversations.length > 500) {
    throw new Error("El historial supera el máximo de 500 conversaciones sincronizables.");
  }
  const snapshot = JSON.parse(JSON.stringify(conversations));
  for (let index = 0; index < snapshot.length; index += 10) {
    await apiRequest("/api/conversations", {
      method: "PUT",
      body: { conversations: snapshot.slice(index, index + 10) }
    });
  }
}

async function loadCloudConversations() {
  const result = await apiRequest("/api/conversations");
  if (!Array.isArray(result)) throw new Error("El historial recibido de la nube no tiene el formato esperado.");
  conversations = result
    .sort((left, right) => timestamp(right.updated_at) - timestamp(left.updated_at))
    .slice(0, 500);
  renderHistory();
  renderConversation();
}

async function authenticate() {
  const submitButton = document.querySelector("#login-submit");
  const email = document.querySelector("#auth-email").value.trim();
  const password = document.querySelector("#auth-password").value;
  submitButton.disabled = true;
  setAuthStatus("Iniciando sesión…");

  try {
    const result = await apiRequest("/api/auth/login", {
      method: "POST",
      body: { email, password }
    });
    if (!result.user?.id || typeof result.sessionToken !== "string") {
      throw new Error("El servidor no devolvió una sesión válida.");
    }

    sessionToken = result.sessionToken;
    currentUser = result.user;
    document.querySelector("#auth-password").value = "";
    updateAccountUi();
    try {
      await queueCloudOperation(() => loadCloudConversations());
    } catch (error) {
      reportCloudError(error, "La sesión inició, pero no se pudo sincronizar el historial.");
    }
    accountModal.close();
    showToast("Sesión iniciada. Tus conversaciones se sincronizan en la nube.");
  } catch (error) {
    console.error("No se pudo completar la autenticación.", error);
    setAuthStatus(error.message || "No se pudo completar la autenticación.", "error");
  } finally {
    submitButton.disabled = false;
  }
}

async function logout() {
  const button = document.querySelector("#logout-button");
  button.disabled = true;
  try {
    window.clearTimeout(cloudSyncTimer);
    await queueCloudOperation(() => uploadConversations());
    const result = await apiRequest("/api/auth/logout", { method: "POST" });
    sessionToken = null;
    currentUser = null;
    conversations = [];
    activeConversationId = null;
    window.clearTimeout(cloudSyncTimer);
    renderHistory();
    renderConversation();
    updateAccountUi();
    accountModal.close();
    showToast(result.warning || "Sesión cerrada. Tus conversaciones siguen guardadas en la nube.", result.warning ? "error" : "");
  } catch (error) {
    console.error("No se pudo cerrar la sesión.", error);
    setAuthStatus(error.message || "No se pudo cerrar la sesión.", "error");
  } finally {
    button.disabled = false;
  }
}

function setAuthStatus(message, type = "") {
  const status = document.querySelector("#auth-status");
  status.textContent = message;
  status.className = `auth-status ${type}`.trim();
}

function updateAccountUi() {
  const signedIn = Boolean(currentUser);
  const email = currentUser?.email || "";
  document.querySelector("#account-action").textContent = signedIn ? email : "Iniciar sesión";
  document.querySelector("#profile-name").textContent = signedIn ? email : "Cuenta de invitado";
  document.querySelector("#profile-description").textContent = signedIn
    ? "Historial sincronizado en la nube"
    : "Inicia sesión para sincronizar";
  document.querySelector("#auth-form").hidden = signedIn || !serverConfig.authConfigured;
  document.querySelector("#logout-button").hidden = !signedIn;
  document.querySelector("#auth-description").textContent = signedIn
    ? "Tu cuenta maestra está activa y tus conversaciones se guardan en la nube."
    : "Inicia sesión con la cuenta maestra autorizada para acceder a Aether.";
  if (!serverConfig.authConfigured) {
    setAuthStatus("Configura SUPABASE_URL, SUPABASE_ANON_KEY y MASTER_EMAIL para activar la cuenta maestra.", "error");
  } else if (signedIn) {
    setAuthStatus(`Sesión iniciada como ${email}.`, "success");
  } else {
    setAuthStatus("");
  }
  document.querySelector("#storage-status").textContent = signedIn
    ? "Tus conversaciones se guardan en la nube"
    : "Inicia sesión para guardar en la nube";
  document.querySelector("#storage-dot").classList.toggle("offline", !signedIn);

  const badge = document.querySelector("#service-badge");
  const serviceStatus = document.querySelector("#service-status");
  badge.classList.toggle("ready", serverConfig.aiConfigured && serverConfig.cloudConfigured);
  badge.classList.toggle("warning", !serverConfig.aiConfigured || !serverConfig.cloudConfigured);
  serviceStatus.textContent = !serverConfig.cloudConfigured
    ? "Configura Supabase"
    : !serverConfig.aiConfigured
      ? "Configura Gemini"
      : "IA conectada";
  updateComposer();
}

async function initializeServices() {
  try {
    serverConfig = await apiRequest("/api/config");
    updateAccountUi();
    if (serverConfig.authConfigured) {
      await captureAuthCallback();
      const session = await apiRequest("/api/auth/session");
      currentUser = session.user || null;
      updateAccountUi();
      if (currentUser) {
        await queueCloudOperation(() => loadCloudConversations());
      }
    }
  } catch (error) {
    console.error("No se pudieron inicializar los servicios.", error);
    showToast(error.message || "No se pudieron inicializar los servicios.", "error");
  }
  updateAccountUi();
}

async function captureAuthCallback() {
  const params = new URLSearchParams(window.location.hash.slice(1));
  const accessToken = params.get("access_token");
  const refreshToken = params.get("refresh_token");
  if (!accessToken && !params.has("error_description")) return;

  try {
    if (params.has("error_description") || !accessToken || !refreshToken) {
      throw new Error(params.get("error_description") || "El enlace de confirmación no contiene una sesión válida.");
    }
    const result = await apiRequest("/api/auth/callback", {
      method: "POST",
      body: {
        access_token: accessToken,
        refresh_token: refreshToken,
        expires_in: Number(params.get("expires_in")) || 3600
      }
    });
    if (!result.user?.id || typeof result.sessionToken !== "string") {
      throw new Error("El servidor no devolvió una sesión válida.");
    }
    sessionToken = result.sessionToken;
    currentUser = result.user;
    setAuthStatus("Correo confirmado. Ya puedes usar tu cuenta.", "success");
    showToast("Correo confirmado. Sesión iniciada.");
  } catch (error) {
    console.error("No se pudo completar la confirmación del correo.", error);
    setAuthStatus(error.message || "No se pudo confirmar el correo.", "error");
  } finally {
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
  }
}

function makeId() {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}

function renderMarkdown(text) {
  const parts = text.split(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g);
  let html = "";
  for (let index = 0; index < parts.length; index += 1) {
    if (index % 3 === 1) {
      const language = escapeHtml(parts[index] || "code");
      const code = escapeHtml(parts[index + 1] || "");
      html += `<div class="code-block"><div class="code-block-head"><span>${language}</span><button class="code-copy" type="button" data-copy-code>${icon("copy")}Copiar</button></div><pre><code>${code}</code></pre></div>`;
      index += 1;
      continue;
    }
    const safeText = escapeHtml(parts[index]);
    const lines = safeText.split("\n");
    const output = [];
    let listItems = [];
    const closeList = () => {
      if (listItems.length) {
        output.push(`<ul>${listItems.map((item) => `<li>${formatInline(item)}</li>`).join("")}</ul>`);
        listItems = [];
      }
    };
    for (const line of lines) {
      if (/^\s*[-*]\s+/.test(line)) {
        listItems.push(line.replace(/^\s*[-*]\s+/, ""));
        continue;
      }
      closeList();
      if (/^###\s+/.test(line)) output.push(`<h3>${formatInline(line.replace(/^###\s+/, ""))}</h3>`);
      else if (line.trim()) output.push(`<p>${formatInline(line)}</p>`);
    }
    closeList();
    html += output.join("");
  }
  return html;
}

function formatInline(text) {
  return text
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>");
}

function renderMessage(message) {
  const article = document.createElement("article");
  article.className = `message ${message.role}`;
  if (message.role === "user") {
    const body = document.createElement("div");
    body.className = "message-body";
    if (message.files?.length) {
      const note = document.createElement("div");
      note.className = "attachment-note";
      note.innerHTML = `${icon("paperclip")} ${message.files.map(escapeHtml).join(", ")}`;
      body.append(note);
    }
    const text = document.createElement("div");
    text.textContent = message.content;
    body.append(text);
    article.append(body);
    return article;
  }

  const avatar = document.createElement("div");
  avatar.className = "message-avatar";
  avatar.innerHTML = icon("spark");
  const body = document.createElement("div");
  body.className = "message-body";
  const label = document.createElement("span");
  label.className = "message-label";
  label.textContent = "Aether";
  const content = document.createElement("div");
  content.className = "message-content";
  content.innerHTML = renderMarkdown(message.content);
  body.append(label, content);
  if (message.content) {
    const actions = document.createElement("div");
    actions.className = "message-actions";
    actions.innerHTML = `<button type="button" data-copy-message>${icon("copy")}Copiar</button>`;
    body.append(actions);
  }
  article.append(avatar, body);
  return article;
}

function renderTypingIndicator() {
  const article = document.createElement("article");
  article.className = "message assistant typing-message";
  article.innerHTML = `<div class="message-avatar">${icon("spark")}</div><div class="message-body"><span class="message-label">Aether · pensando</span><div class="typing-indicator" aria-label="Preparando una respuesta"><span></span><span></span><span></span></div></div>`;
  return article;
}

function renderConversation() {
  const conversation = conversations.find((item) => item.id === activeConversationId);
  const hasMessages = Boolean(conversation?.messages.length);
  welcomeView.hidden = hasMessages;
  messageList.hidden = !hasMessages;
  messageList.replaceChildren();
  if (!hasMessages) return;
  for (const message of conversation.messages) messageList.append(renderMessage(message));
  if (pendingResponses.has(conversation.id) && conversation.messages.at(-1)?.role !== "assistant") {
    messageList.append(renderTypingIndicator());
  }
  chatArea.scrollTop = chatArea.scrollHeight;
}

function renderHistory() {
  conversationList.replaceChildren();
  const visible = conversations.filter((item) =>
    item.title.toLowerCase().includes(currentFilter.toLowerCase())
  );
  emptyHistory.hidden = visible.length > 0;
  emptyHistory.textContent = currentFilter && !visible.length
    ? "No hay conversaciones que coincidan con la búsqueda."
    : conversations.length ? "" : "Aquí aparecerán tus conversaciones.";
  document.querySelector("#clear-search").hidden = !currentFilter;
  document.querySelector("#history-search").hidden = !searchOpen;
  for (const conversation of visible) {
    const row = document.createElement("div");
    row.className = `conversation-item${conversation.id === activeConversationId ? " selected" : ""}`;
    const title = document.createElement("button");
    title.type = "button";
    title.className = "conversation-title";
    title.textContent = conversation.title;
    title.setAttribute("aria-label", `Abrir conversación: ${conversation.title}`);
    title.addEventListener("click", () => openConversation(conversation.id));
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "conversation-delete";
    remove.setAttribute("aria-label", `Borrar ${conversation.title}`);
    remove.innerHTML = icon("close");
    row.append(title, remove);
    remove.addEventListener("click", () => deleteConversation(conversation.id));
    conversationList.append(row);
  }
}

function openConversation(id) {
  activeConversationId = id;
  renderConversation();
  renderHistory();
  updateComposer();
  closeSidebar();
}

function startNewConversation() {
  activeConversationId = null;
  selectedFiles = [];
  renderAttachments();
  renderConversation();
  renderHistory();
  updateComposer();
  promptInput.focus();
  closeSidebar();
}

function deleteConversation(id) {
  conversations = conversations.filter((item) => item.id !== id);
  if (activeConversationId === id) activeConversationId = null;
  if (currentUser) {
    window.clearTimeout(cloudSyncTimer);
    queueCloudOperation(() =>
      apiRequest(`/api/conversations/${encodeURIComponent(id)}`, { method: "DELETE" })
    ).catch((error) => reportCloudError(error, "No se pudo borrar la conversación de la nube."));
  }
  renderHistory();
  renderConversation();
  updateComposer();
}

function titleFromMessage(text) {
  const clean = text.trim().replace(/\s+/g, " ");
  return clean.length > 40 ? `${clean.slice(0, 37)}…` : clean;
}

async function requestAssistantReply(messages) {
  const payload = await apiRequest("/api/chat", {
    method: "POST",
    body: { messages }
  });
  if (typeof payload.reply !== "string") {
    throw new Error("La IA no devolvió una respuesta en el formato esperado.");
  }
  return payload.reply;
}

function appendMessage(role, content, files = []) {
  const conversation = conversations.find((item) => item.id === activeConversationId);
  if (!conversation) return;
  conversation.messages.push({ role, content, ...(files.length ? { files } : {}) });
  conversation.updated_at = new Date().toISOString();
  if (conversation.messages.length === 1) conversation.title = titleFromMessage(content || files[0]);
  saveConversations();
  renderConversation();
  renderHistory();
}

function sendMessage(text) {
  const content = text.trim();
  const files = selectedFiles.map((file) => file.name);
  if (!content && !files.length) return;
  if (!currentUser) {
    showToast("Inicia sesión para conversar y guardar el historial en la nube.", "error");
    accountModal.showModal();
    return;
  }
  if (!serverConfig.aiConfigured) {
    showToast("Configura GEMINI_API_KEY y GEMINI_MODEL.", "error");
    return;
  }
  if (!activeConversationId) {
    const conversation = { id: makeId(), title: "Nuevo chat", messages: [] };
    conversations.unshift(conversation);
    activeConversationId = conversation.id;
  }
  const conversationId = activeConversationId;
  pendingResponses.add(conversationId);
  selectedFiles = [];
  renderAttachments();
  appendMessage("user", content || "Por favor, revisa estos archivos adjuntos.", files);
  promptInput.value = "";
  updateComposer();
  chatArea.scrollTop = chatArea.scrollHeight;
  const conversation = conversations.find((item) => item.id === conversationId);
  requestAssistantReply(conversation.messages.slice(-40)).then((reply) => {
    const conversation = conversations.find((item) => item.id === conversationId);
    if (!conversation) {
      pendingResponses.delete(conversationId);
      updateComposer();
      return;
    }
    const response = { role: "assistant", content: "" };
    conversation.messages.push(response);
    if (activeConversationId === conversationId) renderConversation();
    const chunks = reply.match(/.{1,12}/gs) || [reply];
    let chunkIndex = 0;
    const stream = window.setInterval(() => {
      response.content += chunks[chunkIndex];
      chunkIndex += 1;
      if (activeConversationId === conversationId) {
        const contentElement = messageList.lastElementChild?.querySelector(".message-content");
        if (contentElement) {
          contentElement.innerHTML = renderMarkdown(response.content);
          chatArea.scrollTop = chatArea.scrollHeight;
        }
      }
      if (chunkIndex >= chunks.length) {
        window.clearInterval(stream);
        pendingResponses.delete(conversationId);
        conversation.updated_at = new Date().toISOString();
        saveConversations();
        if (activeConversationId === conversationId) renderConversation();
        renderHistory();
        updateComposer();
      }
    }, 28);
  }).catch((error) => {
    console.error("No se pudo completar la solicitud a Aether.", error);
    pendingResponses.delete(conversationId);
    showToast(error.message || "No se pudo obtener una respuesta de Gemini.", "error");
    if (activeConversationId === conversationId) renderConversation();
    updateComposer();
  });
}

function updateComposer() {
  const waitingForReply = pendingResponses.has(activeConversationId);
  const canChat = Boolean(currentUser && serverConfig.aiConfigured);
  sendButton.disabled = !canChat || waitingForReply || (!promptInput.value.trim() && !selectedFiles.length);
  promptInput.disabled = !canChat || waitingForReply;
  document.querySelector("#attach-button").disabled = !canChat || waitingForReply;
  promptInput.style.height = "auto";
  promptInput.style.height = `${Math.min(promptInput.scrollHeight, 140)}px`;
}

function renderAttachments() {
  attachmentsEl.replaceChildren();
  attachmentsEl.hidden = selectedFiles.length === 0;
  selectedFiles.forEach((file, index) => {
    const chip = document.createElement("div");
    chip.className = "attachment-chip";
    chip.innerHTML = `${icon("paperclip")}`;
    const name = document.createElement("span");
    name.textContent = file.name;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.setAttribute("aria-label", `Remove ${file.name}`);
    remove.innerHTML = icon("close");
    remove.addEventListener("click", () => {
      selectedFiles.splice(index, 1);
      renderAttachments();
      updateComposer();
    });
    chip.append(name, remove);
    attachmentsEl.append(chip);
  });
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    showToast("Copiado al portapapeles.");
  } catch (error) {
    console.error("Could not copy text.", error);
    showToast("El portapapeles no está disponible en este navegador.", "error");
  }
}

function openSidebar() {
  sidebar.classList.add("open");
  sidebarScrim.classList.add("visible");
}

function closeSidebar() {
  sidebar.classList.remove("open");
  sidebarScrim.classList.remove("visible");
}

function setTheme(theme) {
  document.body.classList.toggle("dark", theme === "dark");
  document.querySelector("#theme-toggle").setAttribute(
    "aria-label", theme === "dark" ? "Activar tema claro" : "Activar tema oscuro"
  );
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  sendMessage(promptInput.value);
});
promptInput.addEventListener("input", updateComposer);
promptInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    form.requestSubmit();
  }
});
document.querySelector("#new-chat").addEventListener("click", startNewConversation);
document.querySelector("#open-sidebar").addEventListener("click", openSidebar);
document.querySelector("#close-sidebar").addEventListener("click", closeSidebar);
sidebarScrim.addEventListener("click", closeSidebar);
document.querySelectorAll(".suggestion-card").forEach((card) => {
  card.addEventListener("click", () => {
    promptInput.value = card.dataset.prompt || "";
    updateComposer();
    form.requestSubmit();
  });
});
document.querySelector("#attach-button").addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", () => {
  const allowed = Array.from(fileInput.files || []);
  const oversized = allowed.filter((file) => file.size > 10 * 1024 * 1024);
  if (oversized.length) showToast("Los archivos deben pesar 10 MB o menos.", "error");
  selectedFiles = [...selectedFiles, ...allowed.filter((file) => file.size <= 10 * 1024 * 1024)];
  renderAttachments();
  updateComposer();
  fileInput.value = "";
});
document.querySelector("#search-conversations").addEventListener("click", () => {
  searchOpen = true;
  renderHistory();
  document.querySelector("#history-search").focus();
});
document.querySelector("#history-search").addEventListener("input", (event) => {
  currentFilter = event.target.value.trim();
  renderHistory();
});
document.querySelector("#clear-search").addEventListener("click", () => {
  currentFilter = "";
  document.querySelector("#history-search").value = "";
  renderHistory();
});
document.querySelector("#chats-link").addEventListener("click", () => {
  currentFilter = "";
  searchOpen = false;
  document.querySelector("#history-search").value = "";
  renderHistory();
  startNewConversation();
});
document.querySelector("#account-button").addEventListener("click", () => accountModal.showModal());
document.querySelector("#topbar-account").addEventListener("click", () => accountModal.showModal());
document.querySelector("#auth-form").addEventListener("submit", (event) => {
  event.preventDefault();
  authenticate();
});
document.querySelector("#logout-button").addEventListener("click", logout);
document.querySelector("#settings-button").addEventListener("click", () => settingsModal.showModal());
document.querySelector("#theme-toggle").addEventListener("click", () => {
  setTheme(document.body.classList.contains("dark") ? "light" : "dark");
});
document.querySelector("#settings-theme").addEventListener("click", () => {
  setTheme(document.body.classList.contains("dark") ? "light" : "dark");
});
document.querySelector("#delete-conversations").addEventListener("click", () => {
  if (!conversations.length) {
    showToast("No hay conversaciones guardadas para borrar.");
    return;
  }
  if (!window.confirm("¿Borrar todas las conversaciones guardadas en la nube?")) return;
  conversations = [];
  activeConversationId = null;
  window.clearTimeout(cloudSyncTimer);
  if (currentUser) {
    queueCloudOperation(() => apiRequest("/api/conversations", { method: "DELETE" }))
      .catch((error) => reportCloudError(error, "No se pudieron borrar todas las conversaciones de la nube."));
  }
  renderHistory();
  renderConversation();
  updateComposer();
  settingsModal.close();
  showToast("Se borraron las conversaciones guardadas en la nube.");
});
messageList.addEventListener("click", (event) => {
  const codeButton = event.target.closest("[data-copy-code]");
  if (codeButton) {
    copyText(codeButton.closest(".code-block").querySelector("pre code").textContent);
    return;
  }
  const messageButton = event.target.closest("[data-copy-message]");
  if (messageButton) {
    const messages = conversations.find((item) => item.id === activeConversationId)?.messages || [];
    const message = [...messages].reverse().find((item) => item.role === "assistant");
    if (message) copyText(message.content);
  }
});
document.addEventListener("keydown", (event) => {
  const modifier = event.metaKey || event.ctrlKey;
  if (modifier && event.key.toLowerCase() === "k") {
    event.preventDefault();
    startNewConversation();
  }
  if (modifier && event.key === "/") {
    event.preventDefault();
    document.querySelector("#search-conversations").click();
  }
  if (event.key === "Escape") closeSidebar();
});

clearLegacyBrowserData();
setTheme("light");
renderHistory();
updateComposer();
initializeServices();
