import { NetplayConnection, cloneInputState, createNeutralInput } from "./netplay.js";

const maxInputDelayFrames = 800;

const dom = {
  displayName: document.querySelector("#display-name"),
  backendSelect: document.querySelector("#backend-select"),
  delayFrames: document.querySelector("#delay-frames"),
  hostRoom: document.querySelector("#host-room"),
  roomCode: document.querySelector("#room-code"),
  joinRoom: document.querySelector("#join-room"),
  leaveRoom: document.querySelector("#leave-room"),
  activeRoom: document.querySelector("#active-room"),
  playerRole: document.querySelector("#player-role"),
  activeBackend: document.querySelector("#active-backend"),
  transportMode: document.querySelector("#transport-mode"),
  connectionBadge: document.querySelector("#connection-badge"),
  romFile: document.querySelector("#rom-file"),
  romBadge: document.querySelector("#rom-badge"),
  romName: document.querySelector("#rom-name"),
  romSize: document.querySelector("#rom-size"),
  romHash: document.querySelector("#rom-hash"),
  romStatus: document.querySelector("#rom-status"),
  readyToggle: document.querySelector("#ready-toggle"),
  playersList: document.querySelector("#players-list"),
  streamStage: document.querySelector("#stream-stage"),
  streamStatus: document.querySelector("#stream-status"),
  eventLog: document.querySelector("#event-log"),
  backendBadge: document.querySelector("#backend-badge"),
  telemetryPing: document.querySelector("#telemetry-ping"),
  telemetryOffset: document.querySelector("#telemetry-offset"),
  telemetryFrame: document.querySelector("#telemetry-frame"),
  telemetryApply: document.querySelector("#telemetry-apply"),
  telemetrySession: document.querySelector("#telemetry-session"),
  telemetryDelay: document.querySelector("#telemetry-delay")
};

const connection = new NetplayConnection(buildSocketUrl());
const appState = {
  clientId: null,
  room: null,
  localPlayerIndex: null,
  transport: "-",
  backends: [],
  localInput: createNeutralInput(),
  inputDirty: false,
  lastSentInputAt: 0,
  lastApplyFrame: null,
  latestFrame: null,
  uploading: false,
  uploadedRomMeta: null,
  mediaMode: null,
  mediaSessionId: null
};

const flushInputTimer = window.setInterval(() => flushInputState(false), 80);
void flushInputTimer;

connection.addEventListener("status", (event) => {
  const status = event.detail.status;
  const label =
    status === "connected" ? "conectado" : status === "closed" ? "cerrado" : status === "error" ? "error" : status;
  setBadge(dom.connectionBadge, label, status === "connected" ? "good" : status === "error" ? "bad" : "warn");
  if (status === "closed") {
    setStreamStatus("Conexion cerrada.");
  }
});

connection.addEventListener("telemetry", (event) => {
  dom.telemetryPing.textContent = event.detail.pingMs == null ? "-" : `${Math.round(event.detail.pingMs)} ms`;
  dom.telemetryOffset.textContent = `${Math.round(event.detail.serverOffsetMs ?? 0)} ms`;
});

connection.addEventListener("hello", (event) => {
  appState.clientId = event.detail.clientId;
  appState.transport = event.detail.transport ?? "-";
  appState.backends = Array.isArray(event.detail.backends) ? event.detail.backends : [];
  renderBackendOptions();
  render();
});

connection.addEventListener("joined-room", (event) => {
  appState.room = event.detail.room;
  appState.localPlayerIndex = event.detail.playerIndex;
  syncRoomSettings();
  setStreamStatus("Sala creada. Sube la ROM al servidor o espera al host.");
  logEvent(`Entraste a la sala ${event.detail.room.code} como P${event.detail.playerIndex + 1}.`);
  render();
});

connection.addEventListener("room-update", (event) => {
  appState.room = event.detail.room;
  syncRoomSettings();
  render();
});

connection.addEventListener("session-start", (event) => {
  const startsAt = new Date(event.detail.startAt).toLocaleTimeString();
  setStreamStatus(`Sesion ${event.detail.sessionId} programada para ${startsAt}.`);
  dom.telemetrySession.textContent = event.detail.sessionId;
  renderStagePlaceholder("Cuenta regresiva", "La simulacion autoritativa esta por arrancar.");
  logEvent(`Sesion ${event.detail.sessionId} programada para ${startsAt}.`);
});

connection.addEventListener("session-live", (event) => {
  setStreamStatus(`Backend autoritativo en vivo: ${event.detail.backendId}.`);
  logEvent(`Sesion ${event.detail.sessionId} ya esta en vivo.`);
  if (event.detail.backendId === "mupen64plus") {
    appState.mediaMode = "mupen64plus";
    appState.mediaSessionId = event.detail.sessionId;
    renderMupenMedia(event.detail.videoUrl, event.detail.audioUrl);
  }
});

connection.addEventListener("session-aborted", (event) => {
  appState.mediaMode = null;
  appState.mediaSessionId = null;
  setStreamStatus(`Sesion detenida: ${event.detail.reason}`);
  renderStagePlaceholder("Sesion detenida", event.detail.reason ?? "Sin motivo.");
  dom.telemetrySession.textContent = "-";
  dom.telemetryFrame.textContent = "-";
  dom.telemetryApply.textContent = "-";
  logEvent(`Sesion cancelada: ${event.detail.reason}`);
  render();
});

connection.addEventListener("authoritative-frame", (event) => {
  if (appState.mediaMode === "mupen64plus") {
    return;
  }
  appState.latestFrame = event.detail.frame;
  dom.telemetryFrame.textContent = String(event.detail.frame);
  dom.telemetrySession.textContent = event.detail.sessionId;
  if (event.detail.hud?.inputDelayFrames != null) {
    dom.telemetryDelay.textContent = `${event.detail.hud.inputDelayFrames} frames`;
  }
  dom.streamStage.innerHTML = event.detail.svg;
});

connection.addEventListener("session-telemetry", (event) => {
  dom.telemetryFrame.textContent = String(event.detail.frame);
  dom.telemetryDelay.textContent = `${event.detail.inputDelayFrames} frames`;
});

connection.addEventListener("input-ack", (event) => {
  appState.lastApplyFrame = event.detail.applyFrame;
  dom.telemetryApply.textContent = String(event.detail.applyFrame);
});

connection.addEventListener("error", (event) => {
  logEvent(`Error servidor: ${event.detail.message}`);
});

dom.hostRoom.addEventListener("click", () => {
  connection.send("create-room", {
    displayName: dom.displayName.value,
    backendId: dom.backendSelect.value,
    inputDelayFrames: Number(dom.delayFrames.value)
  });
});

dom.joinRoom.addEventListener("click", () => {
  connection.send("join-room", {
    displayName: dom.displayName.value,
    roomCode: dom.roomCode.value
  });
});

dom.leaveRoom.addEventListener("click", () => {
  connection.send("leave-room");
  appState.room = null;
  appState.localPlayerIndex = null;
  appState.uploadedRomMeta = null;
  appState.latestFrame = null;
  appState.lastApplyFrame = null;
  setStreamStatus("Saliste de la sala.");
  renderStagePlaceholder("Sin sesion", "Crea o unete a una sala para empezar.");
  render();
});

dom.backendSelect.addEventListener("change", () => {
  if (isLocalHost()) {
    connection.send("update-settings", {
      backendId: dom.backendSelect.value,
      inputDelayFrames: Number(dom.delayFrames.value)
    });
  }
});

dom.delayFrames.addEventListener("change", () => {
  const sanitized = clamp(Number(dom.delayFrames.value), 1, maxInputDelayFrames);
  dom.delayFrames.value = String(sanitized);
  if (isLocalHost()) {
    connection.send("update-settings", {
      backendId: dom.backendSelect.value,
      inputDelayFrames: sanitized
    });
  }
});

dom.readyToggle.addEventListener("click", () => {
  const localPlayer = getLocalPlayer();
  if (!appState.room || !appState.room.rom || !localPlayer) {
    return;
  }

  connection.send("ready", {
    ready: !localPlayer.ready
  });
});

dom.romFile.addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  if (!file) {
    return;
  }

  if (!isLocalHost()) {
    logEvent("Solo el host puede subir la ROM al servidor.");
    dom.romFile.value = "";
    return;
  }

  if (!appState.room) {
    logEvent("Crea una sala antes de subir la ROM.");
    dom.romFile.value = "";
    return;
  }

  await uploadRomToServer(file);
  dom.romFile.value = "";
});

window.addEventListener("keydown", (event) => handleKey(event, true));
window.addEventListener("keyup", (event) => handleKey(event, false));

renderBackendOptions();
renderStagePlaceholder("Esperando stream", "Conectando con el servidor...");
await connection.connect();
render();

async function uploadRomToServer(file) {
  appState.uploading = true;
  appState.uploadedRomMeta = {
    name: file.name,
    size: file.size,
    sha256: "calculando..."
  };
  setStreamStatus("Subiendo ROM al servidor...");
  render();

  try {
    const buffer = await file.arrayBuffer();
    const sha256 = await sha256Hex(buffer);
    appState.uploadedRomMeta = {
      name: file.name,
      size: file.size,
      sha256
    };
    render();

    const response = await fetch(`/api/rooms/${appState.room.code}/rom`, {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        "x-client-id": appState.clientId,
        "x-rom-name": encodeURIComponent(file.name),
        "x-rom-sha256": encodeURIComponent(sha256)
      },
      body: file
    });

    const payload = await response.json();
    if (!response.ok) {
      throw new Error(payload.error ?? "Fallo la subida.");
    }

    appState.uploadedRomMeta = payload.rom;
    setStreamStatus("ROM subida al servidor. Esperando ready de ambos jugadores.");
    logEvent(`ROM subida al servidor: ${payload.rom.name}.`);
  } catch (error) {
    setStreamStatus("Fallo la subida de la ROM.");
    logEvent(error instanceof Error ? error.message : "Fallo la subida de la ROM.");
  } finally {
    appState.uploading = false;
    render();
  }
}

function handleKey(event, pressed) {
  if (shouldIgnoreKeyboardEvent()) {
    return;
  }

  const button = KEY_MAP[event.code];
  if (!button) {
    return;
  }

  if (appState.localInput[button] === pressed) {
    return;
  }

  event.preventDefault();
  appState.localInput[button] = pressed;
  appState.inputDirty = true;
  flushInputState(true);
}

function flushInputState(force) {
  if (!appState.room?.session?.live) {
    return;
  }

  const now = Date.now();
  if (!force && !appState.inputDirty && now - appState.lastSentInputAt < 110) {
    return;
  }

  connection.send("input-state", {
    roomCode: appState.room.code,
    state: cloneInputState(appState.localInput),
    clientTime: now
  });
  appState.inputDirty = false;
  appState.lastSentInputAt = now;
}

function syncRoomSettings() {
  if (!appState.room) {
    return;
  }
  dom.backendSelect.value = appState.room.settings.backendId;
  dom.delayFrames.value = String(appState.room.settings.inputDelayFrames);
  dom.telemetryDelay.textContent = `${appState.room.settings.inputDelayFrames} frames`;
  dom.backendBadge.textContent = appState.room.settings.backendId;
  if (appState.room.settings.backendId !== "mupen64plus") {
    appState.mediaMode = null;
    appState.mediaSessionId = null;
  }
  if (!appState.room.session?.live) {
    if (appState.room.rom) {
      setStreamStatus("ROM cargada. Esperando ready de ambos jugadores.");
      renderStagePlaceholder("Esperando ready", "Cuando ambos jugadores esten listos, el servidor arranca la simulacion.");
    } else {
      setStreamStatus("Falta subir la ROM al servidor.");
      renderStagePlaceholder("Esperando ROM", "El host debe subir la ROM al servidor antes de iniciar.");
    }
  }
}

function render() {
  const room = appState.room;
  const localPlayer = getLocalPlayer();
  const roomRom = room?.rom ?? appState.uploadedRomMeta;

  dom.activeRoom.textContent = room?.code ?? "-";
  dom.playerRole.textContent = localPlayer ? `P${localPlayer.playerIndex + 1}${isLocalHost() ? " / host" : ""}` : "-";
  dom.activeBackend.textContent = room?.settings.backendId ?? dom.backendSelect.value ?? "-";
  dom.transportMode.textContent = appState.transport;
  dom.leaveRoom.disabled = !room;
  dom.readyToggle.disabled = !room || !room.rom;
  dom.readyToggle.textContent = localPlayer?.ready ? "Quitar ready" : "Marcar ready";
  dom.romFile.disabled = !room || !isLocalHost() || appState.uploading;
  dom.romName.textContent = roomRom?.name ?? "-";
  dom.romSize.textContent = roomRom?.size ? formatBytes(roomRom.size) : "-";
  dom.romHash.textContent = roomRom?.sha256 ? shortenHash(roomRom.sha256) : "-";
  dom.romStatus.textContent = appState.uploading
    ? "subiendo..."
    : room?.rom
      ? "lista en servidor"
      : isLocalHost()
        ? "pendiente de subida"
        : "esperando al host";

  setBadge(
    dom.romBadge,
    appState.uploading ? "subiendo" : room?.rom ? "lista" : "sin subir",
    appState.uploading ? "warn" : room?.rom ? "good" : "warn"
  );
  setBadge(dom.backendBadge, room?.settings.backendId ?? dom.backendSelect.value ?? "-", "warn");
  renderPlayers(room);
}

function renderPlayers(room) {
  dom.playersList.replaceChildren();
  if (!room) {
    const empty = document.createElement("li");
    empty.className = "player-card";
    empty.textContent = "No estas dentro de ninguna sala.";
    dom.playersList.append(empty);
    return;
  }

  for (const player of room.players) {
    const freshness = player.lastInputAt ? `${Math.max(0, Date.now() - player.lastInputAt)} ms` : "sin inputs";
    const item = document.createElement("li");
    item.className = "player-card";
    item.innerHTML = `
      <strong>P${player.playerIndex + 1} · ${escapeHtml(player.displayName)}</strong>
      <div class="muted">${player.clientId === room.hostClientId ? "host" : "guest"} · ${player.ready ? "ready" : "waiting"}</div>
      <div class="muted">${escapeHtml(freshness)}</div>
    `;
    dom.playersList.append(item);
  }
}

function renderBackendOptions() {
  const currentValue = dom.backendSelect.value || "demo-authoritative";
  dom.backendSelect.replaceChildren();

  const backends = appState.backends.length
    ? appState.backends
    : [
        {
          id: "demo-authoritative",
          label: "Authoritative demo stream",
          available: true
        }
      ];

  for (const backend of backends) {
    const option = document.createElement("option");
    option.value = backend.id;
    option.textContent = backend.available ? backend.label : `${backend.label} (no disponible)`;
    option.disabled = !backend.available;
    dom.backendSelect.append(option);
  }

  const nextValue =
    backends.find((backend) => backend.available && backend.id === currentValue)?.id ??
    backends.find((backend) => backend.available && backend.id === "mupen64plus")?.id ??
    backends.find((backend) => backend.available)?.id ??
    "demo-authoritative";
  dom.backendSelect.value = nextValue;
}

function getLocalPlayer() {
  return appState.room?.players.find((player) => player.clientId === appState.clientId) ?? null;
}

function isLocalHost() {
  return Boolean(appState.room && appState.room.hostClientId === appState.clientId);
}

function setStreamStatus(message) {
  dom.streamStatus.textContent = message;
}

function renderStagePlaceholder(title, message) {
  dom.streamStage.innerHTML = `
    <div class="stage-empty">
      <div class="stage-note">
        <strong>${escapeHtml(title)}</strong>
        <p>${escapeHtml(message)}</p>
      </div>
    </div>
  `;
}

function renderMupenMedia(videoUrl, audioUrl) {
  const activeSessionId = appState.mediaSessionId;
  const wrapper = document.createElement("div");
  wrapper.className = "stage-media";

  const image = document.createElement("img");
  image.className = "stage-stream";
  image.alt = "Mupen64Plus stream";
  let videoAttempts = 0;
  const loadVideo = () => {
    if (appState.mediaMode !== "mupen64plus" || appState.mediaSessionId !== activeSessionId) {
      return;
    }
    const nextUrl = new URL(videoUrl, window.location.origin);
    nextUrl.searchParams.set("attempt", String(videoAttempts));
    nextUrl.searchParams.set("ts", String(Date.now()));
    image.src = nextUrl.toString();
  };
  image.addEventListener("error", () => {
    videoAttempts += 1;
    window.setTimeout(loadVideo, Math.min(1500, 250 * videoAttempts));
  });
  loadVideo();
  wrapper.append(image);

  const audioBar = document.createElement("div");
  audioBar.className = "audio-bar";
  const audio = document.createElement("audio");
  audio.controls = true;
  audio.autoplay = true;
  audio.playsInline = true;
  let audioAttempts = 0;
  const note = document.createElement("p");
  note.className = "muted";
  const loadAudio = () => {
    if (appState.mediaMode !== "mupen64plus" || appState.mediaSessionId !== activeSessionId) {
      return;
    }
    const nextUrl = new URL(audioUrl, window.location.origin);
    nextUrl.searchParams.set("attempt", String(audioAttempts));
    nextUrl.searchParams.set("ts", String(Date.now()));
    audio.src = nextUrl.toString();
    void audio.play().catch(() => {
      note.textContent = "El navegador bloqueo el audio automatico. Usa Play manualmente.";
    });
  };
  audio.addEventListener("canplay", () => {
    void audio.play().catch(() => {
      note.textContent = "El navegador bloqueo el audio automatico. Usa Play manualmente.";
    });
  });
  audio.addEventListener("error", () => {
    audioAttempts += 1;
    window.setTimeout(loadAudio, Math.min(1500, 250 * audioAttempts));
  });
  loadAudio();
  audioBar.append(audio);

  note.textContent = "Si el navegador bloquea el audio automatico, usa Play manualmente.";
  audioBar.append(note);

  dom.streamStage.replaceChildren(wrapper, audioBar);
}

function setBadge(element, label, tone = "") {
  element.textContent = label;
  element.className = "badge";
  if (tone === "good") {
    element.classList.add("badge-good");
  } else if (tone === "bad") {
    element.classList.add("badge-bad");
  } else if (tone === "warn") {
    element.classList.add("badge-warn");
  }
}

function logEvent(message) {
  const entry = document.createElement("div");
  entry.className = "event-entry";
  entry.innerHTML = `<time>${new Date().toLocaleTimeString()}</time><div>${escapeHtml(message)}</div>`;
  dom.eventLog.prepend(entry);
  while (dom.eventLog.children.length > 18) {
    dom.eventLog.lastElementChild?.remove();
  }
}

function buildSocketUrl() {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}`;
}

async function sha256Hex(buffer) {
  const hashBuffer = await crypto.subtle.digest("SHA-256", buffer);
  return [...new Uint8Array(hashBuffer)].map((value) => value.toString(16).padStart(2, "0")).join("");
}

function shortenHash(hash) {
  return hash ? `${hash.slice(0, 10)}...${hash.slice(-6)}` : "-";
}

function formatBytes(bytes) {
  if (!bytes) {
    return "0 B";
  }
  const units = ["B", "KB", "MB", "GB"];
  const power = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** power).toFixed(power === 0 ? 0 : 2)} ${units[power]}`;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, Number.isFinite(value) ? value : min));
}

function shouldIgnoreKeyboardEvent() {
  const active = document.activeElement;
  return Boolean(active && active.matches("input, textarea, select"));
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const KEY_MAP = {
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
  KeyW: "up",
  KeyS: "down",
  KeyA: "left",
  KeyD: "right",
  KeyJ: "a",
  KeyK: "b",
  ShiftLeft: "z",
  ShiftRight: "z",
  Enter: "start",
  KeyU: "l",
  KeyI: "r"
};
