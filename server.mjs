import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, "public");
const romDir = path.join(tmpdir(), "n64-netplay-lab-roms");
const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 3000);
const maxRomSizeBytes = 128 * 1024 * 1024;
const frameMs = 1000 / 60;
const maxInputDelayFrames = 800;
const mupenVerbose = process.env.MUPEN_VERBOSE === "1";
const inputDebug = process.env.MUPEN_LOG_INPUT === "1";
const rooms = new Map();
const clients = new Map();
let nextClientId = 1;
let shuttingDown = false;
const execFileAsync = promisify(execFile);

await mkdir(romDir, { recursive: true });

const mupenBinary = detectBinary(["/usr/games/mupen64plus", "mupen64plus"]);
const xvfbBinary = detectBinary(["/usr/bin/Xvfb", "Xvfb"]);
const xdotoolBinary = detectBinary(["/usr/bin/xdotool", "xdotool"]);
const pulseaudioBinary = detectBinary(["/usr/bin/pulseaudio", "pulseaudio"]);
const pactlBinary = detectBinary(["/usr/bin/pactl", "pactl"]);
const ffmpegBinary = detectBinary(["/usr/bin/ffmpeg", "ffmpeg"]);
const pythonBinary = detectBinary(["/usr/bin/python3", "python3"]);
const pluginDir = "/usr/lib/x86_64-linux-gnu/mupen64plus";
const dataDir = "/usr/share/games/mupen64plus";
const virtualGamepadHelperPath = path.join(__dirname, "scripts", "virtual_gamepad.py");
const uinputDevicePath = detectUinputDevicePath();
const mupenPluginProfiles = [
  {
    label: "z64 software renderer",
    videoPlugin: "mupen64plus-video-z64.so",
    rspPlugin: "mupen64plus-rsp-z64.so"
  },
  {
    label: "Glide64Mk2 renderer",
    videoPlugin: "mupen64plus-video-glide64mk2.so",
    rspPlugin: "mupen64plus-rsp-hle.so"
  },
  {
    label: "Glide64 renderer",
    videoPlugin: "mupen64plus-video-glide64.so",
    rspPlugin: "mupen64plus-rsp-hle.so"
  },
  {
    label: "Arachnoid renderer",
    videoPlugin: "mupen64plus-video-arachnoid.so",
    rspPlugin: "mupen64plus-rsp-hle.so"
  },
  {
    label: "Rice renderer",
    videoPlugin: "mupen64plus-video-rice.so",
    rspPlugin: "mupen64plus-rsp-hle.so"
  }
];
const selectedMupenProfile = detectMupenPluginProfile();
const backendCatalog = [
  {
    id: "demo-authoritative",
    label: "Authoritative demo stream",
    available: true,
    description: "Servidor autoritativo con stream SVG para validar input, salas y latencia."
  },
  {
    id: "mupen64plus",
    label: "Mupen64Plus adapter",
    available: Boolean(mupenBinary && xvfbBinary && xdotoolBinary && pulseaudioBinary && pactlBinary && ffmpegBinary && selectedMupenProfile),
    description: selectedMupenProfile
      ? `Adapter para un emulador real controlado por el servidor. Renderer activo: ${selectedMupenProfile.label}.`
      : "Adapter para un emulador real controlado por el servidor.",
    reason: resolveMupenUnavailableReason()
  }
];

const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm"
};

const KNOWN_BUTTONS = ["up", "down", "left", "right", "a", "b", "z", "start", "l", "r"];

const server = createServer(async (req, res) => {
  try {
    const requestUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

    if (req.method === "POST" && requestUrl.pathname.startsWith("/api/rooms/") && requestUrl.pathname.endsWith("/rom")) {
      await handleRomUpload(req, res, requestUrl);
      return;
    }

    if (req.method === "GET" && requestUrl.pathname.startsWith("/api/rooms/") && requestUrl.pathname.endsWith("/video.mjpeg")) {
      handleVideoStream(req, res, requestUrl);
      return;
    }

    if (req.method === "GET" && requestUrl.pathname.startsWith("/api/rooms/") && requestUrl.pathname.endsWith("/audio.mp3")) {
      handleAudioStream(req, res, requestUrl);
      return;
    }

    const pathname = requestUrl.pathname === "/" ? "/index.html" : requestUrl.pathname;
    const safePath = path.normalize(path.join(publicDir, pathname));

    if (!safePath.startsWith(publicDir)) {
      sendHttp(res, 403, "text/plain; charset=utf-8", "Forbidden");
      return;
    }

    const file = await readFile(safePath);
    const extension = path.extname(safePath).toLowerCase();
    sendHttp(res, 200, MIME_TYPES[extension] ?? "application/octet-stream", file);
  } catch {
    sendHttp(res, 404, "text/plain; charset=utf-8", "Not found");
  }
});

server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  const upgrade = req.headers.upgrade;

  if (!key || typeof key !== "string" || upgrade?.toLowerCase() !== "websocket") {
    socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
    socket.destroy();
    return;
  }

  const acceptKey = createHash("sha1")
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");

  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${acceptKey}`,
      "\r\n"
    ].join("\r\n")
  );

  const client = {
    id: String(nextClientId++),
    socket,
    buffer: Buffer.alloc(0),
    roomCode: null,
    playerIndex: null,
    displayName: null,
    closed: false,
    lastPingAt: null,
    latencyMs: null
  };

  clients.set(client.id, client);
  send(client, "hello", {
    clientId: client.id,
    serverTime: Date.now(),
    backends: backendCatalog,
    transport: "authoritative-websocket-stream"
  });

  socket.on("data", (chunk) => {
    client.buffer = Buffer.concat([client.buffer, chunk]);
    parseFrames(client);
  });
  socket.on("close", () => disconnectClient(client));
  socket.on("end", () => disconnectClient(client));
  socket.on("error", () => disconnectClient(client));
});

server.listen(port, host, () => {
  console.log(`Authoritative N64 lab running at http://${host}:${port}`);
  if (selectedMupenProfile) {
    console.log(`Mupen64Plus renderer selected: ${selectedMupenProfile.label} (${selectedMupenProfile.videoPlugin})`);
  }
  if (uinputDevicePath) {
    console.log(`Virtual gamepads enabled via ${uinputDevicePath}`);
  } else {
    console.log("Virtual gamepads unavailable: /dev/uinput no esta listo. El fallback por teclado solo expone 1 control usable en Mupen64Plus.");
  }
});

process.on("SIGINT", () => {
  void shutdownServer("SIGINT");
});

process.on("SIGTERM", () => {
  void shutdownServer("SIGTERM");
});

async function handleRomUpload(req, res, requestUrl) {
  try {
    const match = requestUrl.pathname.match(/^\/api\/rooms\/([A-Z0-9]{5})\/rom$/);
    if (!match) {
      sendHttp(res, 404, "application/json; charset=utf-8", JSON.stringify({ error: "Ruta invalida." }));
      return;
    }

    const roomCode = match[1];
    const room = rooms.get(roomCode);
    if (!room) {
      sendHttp(res, 404, "application/json; charset=utf-8", JSON.stringify({ error: "Sala inexistente." }));
      return;
    }

    const clientId = String(req.headers["x-client-id"] ?? "");
    const client = clients.get(clientId);
    if (!client || client.roomCode !== roomCode) {
      sendHttp(res, 403, "application/json; charset=utf-8", JSON.stringify({ error: "Cliente no vinculado a la sala." }));
      return;
    }

    if (room.hostClientId !== clientId) {
      sendHttp(res, 403, "application/json; charset=utf-8", JSON.stringify({ error: "Solo el host puede subir la ROM." }));
      return;
    }

    const contentLength = Number(req.headers["content-length"] ?? 0);
    if (Number.isFinite(contentLength) && contentLength > maxRomSizeBytes) {
      sendHttp(res, 413, "application/json; charset=utf-8", JSON.stringify({ error: "ROM demasiado grande." }));
      return;
    }

    const romBuffer = await readRequestBody(req, maxRomSizeBytes);
    const providedName = decodeHeaderValue(req.headers["x-rom-name"]);
    const romName = sanitizeRomName(providedName || "uploaded.rom");
    const sha256 = createHash("sha256").update(romBuffer).digest("hex");
    const providedSha = decodeHeaderValue(req.headers["x-rom-sha256"]).toLowerCase();

    if (providedSha && providedSha !== sha256) {
      sendHttp(res, 400, "application/json; charset=utf-8", JSON.stringify({ error: "Hash SHA-256 inconsistente." }));
      return;
    }

    const extension = path.extname(romName) || ".rom";
    const storedName = `${room.code}-${sha256}${extension}`;
    const storedPath = path.join(romDir, storedName);
    await writeFile(storedPath, romBuffer);

    room.rom = {
      id: randomBytes(4).toString("hex"),
      name: romName,
      size: romBuffer.length,
      sha256,
      path: storedPath,
      uploadedAt: Date.now()
    };

    resetReadyState(room);
    abortSession(room, "ROM actualizada en el servidor.", { emitUpdate: false });
    broadcastRoomUpdate(room);

    sendHttp(
      res,
      200,
      "application/json; charset=utf-8",
      JSON.stringify({
        ok: true,
        rom: serializeRom(room.rom)
      })
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Fallo la subida de la ROM.";
    const statusCode = message.includes("demasiado grande") ? 413 : 500;
    sendHttp(res, statusCode, "application/json; charset=utf-8", JSON.stringify({ error: message }));
  }
}

function handleVideoStream(req, res, requestUrl) {
  const room = getRoomFromMediaUrl(requestUrl, "video.mjpeg");
  if (!room || !room.session?.live || room.session.backendId !== "mupen64plus") {
    sendHttp(res, 404, "text/plain; charset=utf-8", "Video stream unavailable");
    return;
  }

  if (!room.session.videoClients) {
    room.session.videoClients = new Set();
  }

  res.writeHead(200, {
    "cache-control": "no-store",
    connection: "keep-alive",
    "content-type": "multipart/x-mixed-replace; boundary=frame",
    pragma: "no-cache"
  });

  room.session.videoClients.add(res);
  if (room.session.media?.lastVideoFrame) {
    writeMjpegFrame(res, room.session.media.lastVideoFrame);
  }

  req.on("close", () => {
    room.session?.videoClients?.delete(res);
  });
}

function handleAudioStream(req, res, requestUrl) {
  const room = getRoomFromMediaUrl(requestUrl, "audio.mp3");
  if (!room || !room.session?.live || room.session.backendId !== "mupen64plus") {
    sendHttp(res, 404, "text/plain; charset=utf-8", "Audio stream unavailable");
    return;
  }

  if (!room.session.audioClients) {
    room.session.audioClients = new Set();
  }

  res.writeHead(200, {
    "cache-control": "no-store",
    connection: "keep-alive",
    "content-type": "audio/mpeg",
    pragma: "no-cache"
  });

  room.session.audioClients.add(res);
  req.on("close", () => {
    room.session?.audioClients?.delete(res);
  });
}

function parseFrames(client) {
  while (client.buffer.length >= 2) {
    const firstByte = client.buffer[0];
    const secondByte = client.buffer[1];
    const opcode = firstByte & 0x0f;
    const masked = (secondByte & 0x80) === 0x80;
    let payloadLength = secondByte & 0x7f;
    let offset = 2;

    if (payloadLength === 126) {
      if (client.buffer.length < 4) {
        return;
      }
      payloadLength = client.buffer.readUInt16BE(2);
      offset = 4;
    } else if (payloadLength === 127) {
      if (client.buffer.length < 10) {
        return;
      }
      payloadLength = Number(client.buffer.readBigUInt64BE(2));
      offset = 10;
    }

    let maskingKey = null;
    if (masked) {
      if (client.buffer.length < offset + 4) {
        return;
      }
      maskingKey = client.buffer.subarray(offset, offset + 4);
      offset += 4;
    }

    if (client.buffer.length < offset + payloadLength) {
      return;
    }

    const payload = client.buffer.subarray(offset, offset + payloadLength);
    client.buffer = client.buffer.subarray(offset + payloadLength);
    const decoded = masked ? unmaskPayload(payload, maskingKey) : payload;

    if (opcode === 0x8) {
      closeClient(client);
      return;
    }

    if (opcode === 0x9) {
      sendFrame(client, 0x0a, decoded);
      continue;
    }

    if (opcode !== 0x1) {
      continue;
    }

    try {
      handleMessage(client, JSON.parse(decoded.toString("utf8")));
    } catch {
      send(client, "error", { message: "Invalid JSON payload." });
    }
  }
}

function handleMessage(client, message) {
  switch (message.type) {
    case "create-room":
      handleCreateRoom(client, message);
      break;
    case "join-room":
      handleJoinRoom(client, message);
      break;
    case "update-settings":
      handleUpdateSettings(client, message);
      break;
    case "ready":
      handleReady(client, message);
      break;
    case "input-state":
      handleInputState(client, message);
      break;
    case "sync-ping":
      handleSyncPing(client, message);
      break;
    case "leave-room":
      leaveRoom(client);
      break;
    default:
      send(client, "error", { message: `Unknown message type: ${String(message.type)}` });
  }
}

function handleCreateRoom(client, message) {
  if (client.roomCode) {
    leaveRoom(client);
  }

  const backendId = sanitizeBackendId(message.backendId);
  if (!isBackendAvailable(backendId)) {
    send(client, "error", { message: backendErrorMessage(backendId) });
    return;
  }

  const room = {
    code: generateRoomCode(),
    hostClientId: client.id,
    settings: {
      backendId,
      inputDelayFrames: sanitizeDelayFrames(message.inputDelayFrames)
    },
    clients: new Map(),
    rom: null,
    session: null
  };

  rooms.set(room.code, room);
  addClientToRoom(room, client, sanitizeDisplayName(message.displayName));
  sendJoinedRoom(client, room);
  broadcastRoomUpdate(room);
}

function handleJoinRoom(client, message) {
  if (client.roomCode) {
    leaveRoom(client);
  }

  const roomCode = String(message.roomCode ?? "").trim().toUpperCase();
  const room = rooms.get(roomCode);
  if (!room) {
    send(client, "error", { message: "Sala inexistente." });
    return;
  }

  if (room.clients.size >= 2) {
    send(client, "error", { message: "La sala ya tiene dos jugadores." });
    return;
  }

  addClientToRoom(room, client, sanitizeDisplayName(message.displayName));
  sendJoinedRoom(client, room);
  broadcastRoomUpdate(room);
}

function handleUpdateSettings(client, message) {
  const room = getRoomForClient(client);
  if (!room) {
    return;
  }

  if (room.hostClientId !== client.id) {
    send(client, "error", { message: "Solo el host puede cambiar la configuracion." });
    return;
  }

  const backendId = sanitizeBackendId(message.backendId);
  if (!isBackendAvailable(backendId)) {
    send(client, "error", { message: backendErrorMessage(backendId) });
    return;
  }

  room.settings.backendId = backendId;
  room.settings.inputDelayFrames = sanitizeDelayFrames(message.inputDelayFrames);
  resetReadyState(room);
  abortSession(room, "Configuracion actualizada.", { emitUpdate: false });
  broadcastRoomUpdate(room);
}

function handleReady(client, message) {
  const room = getRoomForClient(client);
  if (!room) {
    return;
  }

  if (!room.rom) {
    send(client, "error", { message: "El host debe subir una ROM al servidor antes de marcar ready." });
    return;
  }

  const player = room.clients.get(client.id);
  if (!player) {
    return;
  }

  player.ready = Boolean(message.ready);
  if (!player.ready) {
    abortSession(room, "Un jugador desmarco ready.", { emitUpdate: false });
  }
  broadcastRoomUpdate(room);
  void maybeStartSession(room);
}

function handleInputState(client, message) {
  const room = getRoomForClient(client);
  if (!room || !room.session?.live) {
    return;
  }

  const player = room.clients.get(client.id);
  if (!player) {
    return;
  }

  const applyFrame = room.session.frame + room.settings.inputDelayFrames;
  const inputState = sanitizeInputState(message.state);
  if (room.session.engine?.applyInputState) {
    room.session.engine.applyInputState(player.playerIndex, inputState, room.settings.inputDelayFrames);
  } else {
    player.scheduledInputs.set(applyFrame, inputState);
  }
  player.lastInputAt = Date.now();

  send(client, "input-ack", {
    applyFrame,
    serverFrame: room.session.frame,
    serverTime: Date.now()
  });
}

function handleSyncPing(client, message) {
  const clientSentAt = Number(message.clientSentAt) || Date.now();
  client.lastPingAt = Date.now();
  send(client, "sync-pong", {
    clientSentAt,
    serverTime: Date.now()
  });
}

function addClientToRoom(room, client, displayName) {
  const usedIndices = new Set([...room.clients.values()].map((entry) => entry.playerIndex));
  const playerIndex = usedIndices.has(0) ? 1 : 0;
  const player = {
    clientId: client.id,
    displayName,
    playerIndex,
    ready: false,
    scheduledInputs: new Map(),
    currentInput: createNeutralInput(),
    lastInputAt: null,
    joinedAt: Date.now()
  };

  room.clients.set(client.id, player);
  client.roomCode = room.code;
  client.playerIndex = playerIndex;
  client.displayName = displayName;
}

function sendJoinedRoom(client, room) {
  send(client, "joined-room", {
    room: serializeRoom(room),
    playerIndex: client.playerIndex
  });
}

function serializeRoom(room) {
  return {
    code: room.code,
    hostClientId: room.hostClientId,
    settings: room.settings,
    rom: serializeRom(room.rom),
    session: room.session
      ? {
          id: room.session.id,
          backendId: room.session.backendId,
          startAt: room.session.startAt,
          live: room.session.live,
          frame: room.session.frame
        }
      : null,
    players: [...room.clients.values()]
      .sort((left, right) => left.playerIndex - right.playerIndex)
      .map((player) => ({
        clientId: player.clientId,
        displayName: player.displayName,
        playerIndex: player.playerIndex,
        ready: player.ready,
        lastInputAt: player.lastInputAt
      }))
  };
}

function serializeRom(rom) {
  if (!rom) {
    return null;
  }
  return {
    id: rom.id,
    name: rom.name,
    size: rom.size,
    sha256: rom.sha256,
    uploadedAt: rom.uploadedAt
  };
}

async function maybeStartSession(room) {
  if (room.session || room.clients.size !== 2 || !room.rom) {
    return;
  }

  const players = [...room.clients.values()];
  if (!players.every((player) => player.ready)) {
    return;
  }

  const session = {
    id: randomBytes(4).toString("hex"),
    backendId: room.settings.backendId,
    startAt: Date.now() + 2000,
    live: false,
    frame: 0,
    engine: null,
    loopHandle: null,
    telemetryHandle: null,
    startupHandle: null,
    media: {
      lastVideoFrame: null
    },
    videoClients: new Set(),
    audioClients: new Set()
  };

  room.session = session;
  broadcastRoomUpdate(room);
  broadcast(room, "session-start", {
    roomCode: room.code,
    sessionId: session.id,
    startAt: session.startAt,
    serverTime: Date.now(),
    backendId: session.backendId
  });

  session.startupHandle = setTimeout(async () => {
    if (room.session !== session) {
      return;
    }

    try {
      session.engine = createRoomEngine(room);
      await Promise.resolve(
        session.engine.start({
        playersCount: room.clients.size,
        roomCode: room.code,
        rom: room.rom,
        sessionId: session.id,
        onVideoFrame: (frameBuffer) => {
          if (room.session !== session) {
            return;
          }
          if (!session.media) {
            session.media = {};
          }
          session.media.lastVideoFrame = frameBuffer;
          for (const response of session.videoClients) {
            writeMjpegFrame(response, frameBuffer);
          }
        },
        onAudioChunk: (chunk) => {
          if (room.session !== session) {
            return;
          }
          for (const response of session.audioClients) {
            response.write(chunk);
          }
        },
        onExit: (reason) => {
          if (room.session === session) {
            abortSession(room, reason, { emitUpdate: true });
          }
        }
        })
      );
      if (room.session !== session) {
        return;
      }
      session.live = true;
      session.frame = 0;
      resetPlayerInputs(room);
      startRoomLoop(room, session);
      broadcastRoomUpdate(room);
      broadcast(room, "session-live", {
        roomCode: room.code,
        sessionId: session.id,
        backendId: session.backendId,
        videoUrl: session.backendId === "mupen64plus" ? `/api/rooms/${room.code}/video.mjpeg?session=${session.id}` : null,
        audioUrl: session.backendId === "mupen64plus" ? `/api/rooms/${room.code}/audio.mp3?session=${session.id}` : null
      });
    } catch (error) {
      abortSession(room, error instanceof Error ? error.message : "No se pudo iniciar el backend.", { emitUpdate: true });
    }
  }, Math.max(0, session.startAt - Date.now()));
}

function startRoomLoop(room, session) {
  if (typeof session.engine.step === "function") {
    session.loopHandle = setInterval(() => {
      if (room.session !== session || !session.live) {
        return;
      }

      const players = [...room.clients.values()].sort((left, right) => left.playerIndex - right.playerIndex);
      const frameInputs = players.map((player) => consumePlayerInputForFrame(player, session.frame));
      const framePayload = session.engine.step(session.frame, frameInputs);

      session.frame += 1;
      broadcast(room, "authoritative-frame", {
        roomCode: room.code,
        sessionId: session.id,
        frame: framePayload.frame,
        svg: framePayload.svg,
        hud: framePayload.hud
      });
    }, frameMs);
  } else {
    session.loopHandle = setInterval(() => {
      if (room.session !== session || !session.live) {
        return;
      }
      session.frame += 1;
    }, frameMs);
  }

  session.telemetryHandle = setInterval(() => {
    if (room.session !== session || !session.live) {
      return;
    }

    broadcast(room, "session-telemetry", {
      roomCode: room.code,
      sessionId: session.id,
      frame: session.frame,
      backendId: session.backendId,
      inputDelayFrames: room.settings.inputDelayFrames,
      players: [...room.clients.values()]
        .sort((left, right) => left.playerIndex - right.playerIndex)
        .map((player) => ({
          playerIndex: player.playerIndex,
          lastInputAt: player.lastInputAt
        }))
    });
  }, 500);
}

function consumePlayerInputForFrame(player, frame) {
  const scheduled = player.scheduledInputs.get(frame);
  if (scheduled) {
    player.currentInput = scheduled;
    player.scheduledInputs.delete(frame);
  }
  return cloneInputState(player.currentInput);
}

function abortSession(room, reason, options = {}) {
  const emitUpdate = options.emitUpdate ?? true;
  if (!room.session) {
    return;
  }

  const session = room.session;
  if (session.startupHandle) {
    clearTimeout(session.startupHandle);
  }
  if (session.loopHandle) {
    clearInterval(session.loopHandle);
  }
  if (session.telemetryHandle) {
    clearInterval(session.telemetryHandle);
  }
  if (session.engine?.stop) {
    session.engine.stop(reason);
  }
  for (const response of session.videoClients ?? []) {
    response.end();
  }
  for (const response of session.audioClients ?? []) {
    response.end();
  }

  room.session = null;
  resetPlayerInputs(room);
  for (const player of room.clients.values()) {
    player.ready = false;
  }

  broadcast(room, "session-aborted", { reason });
  if (emitUpdate) {
    broadcastRoomUpdate(room);
  }
}

function leaveRoom(client) {
  const room = getRoomForClient(client);
  if (!room) {
    return;
  }

  const departingHost = room.hostClientId === client.id;
  room.clients.delete(client.id);
  client.roomCode = null;
  client.playerIndex = null;

  abortSession(room, "Un jugador abandono la sala.", { emitUpdate: false });

  if (!room.clients.size) {
    rooms.delete(room.code);
    return;
  }

  if (departingHost) {
    const nextHost = [...room.clients.values()].sort((left, right) => left.playerIndex - right.playerIndex)[0];
    room.hostClientId = nextHost.clientId;
  }

  resetReadyState(room);
  broadcastRoomUpdate(room);
}

function disconnectClient(client) {
  if (client.closed) {
    return;
  }
  client.closed = true;
  leaveRoom(client);
  clients.delete(client.id);
}

function getRoomForClient(client) {
  return client.roomCode ? rooms.get(client.roomCode) ?? null : null;
}

function broadcastRoomUpdate(room) {
  broadcast(room, "room-update", { room: serializeRoom(room) });
}

function broadcast(room, type, payload, excludedClientId = null) {
  for (const player of room.clients.values()) {
    if (player.clientId === excludedClientId) {
      continue;
    }
    const target = clients.get(player.clientId);
    if (target) {
      send(target, type, payload);
    }
  }
}

function send(client, type, payload = {}) {
  sendFrame(client, 0x1, Buffer.from(JSON.stringify({ type, ...payload })));
}

function sendFrame(client, opcode, payload) {
  if (client.closed) {
    return;
  }
  client.socket.write(encodeFrame(opcode, payload));
}

function closeClient(client) {
  if (!client.closed) {
    client.socket.end(encodeFrame(0x8, Buffer.alloc(0)));
  }
  disconnectClient(client);
}

function encodeFrame(opcode, payload) {
  const payloadLength = payload.length;

  if (payloadLength < 126) {
    return Buffer.concat([Buffer.from([0x80 | opcode, payloadLength]), payload]);
  }

  if (payloadLength < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(payloadLength, 2);
    return Buffer.concat([header, payload]);
  }

  const header = Buffer.alloc(10);
  header[0] = 0x80 | opcode;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(payloadLength), 2);
  return Buffer.concat([header, payload]);
}

function unmaskPayload(payload, maskingKey) {
  const decoded = Buffer.alloc(payload.length);
  for (let index = 0; index < payload.length; index += 1) {
    decoded[index] = payload[index] ^ maskingKey[index % 4];
  }
  return decoded;
}

function sanitizeDisplayName(value) {
  const trimmed = String(value ?? "").trim();
  return trimmed ? trimmed.slice(0, 20) : `Player ${Math.floor(Math.random() * 900 + 100)}`;
}

function sanitizeDelayFrames(value) {
  const parsed = Math.floor(Number(value));
  return Number.isFinite(parsed) ? Math.min(maxInputDelayFrames, Math.max(0, parsed)) : 2;
}

function sanitizeBackendId(value) {
  return value === "mupen64plus" ? "mupen64plus" : "demo-authoritative";
}

function sanitizeRomName(value) {
  return String(value).replaceAll(/[^\w.\- ]/g, "_").slice(0, 120);
}

function sanitizeInputState(state) {
  const normalized = {};
  for (const key of KNOWN_BUTTONS) {
    normalized[key] = Boolean(state?.[key]);
  }
  return normalized;
}

function createNeutralInput() {
  const input = {};
  for (const key of KNOWN_BUTTONS) {
    input[key] = false;
  }
  return input;
}

function cloneInputState(state) {
  return sanitizeInputState(state);
}

function generateRoomCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  do {
    code = Array.from({ length: 5 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join("");
  } while (rooms.has(code));
  return code;
}

function sendHttp(res, statusCode, contentType, body) {
  res.writeHead(statusCode, {
    "cache-control": "no-store",
    "content-type": contentType
  });
  res.end(body);
}

async function readRequestBody(req, limit) {
  const chunks = [];
  let size = 0;

  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      throw new Error("ROM demasiado grande.");
    }
    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
}

function resetReadyState(room) {
  for (const player of room.clients.values()) {
    player.ready = false;
  }
}

function resetPlayerInputs(room) {
  for (const player of room.clients.values()) {
    player.scheduledInputs.clear();
    player.currentInput = createNeutralInput();
    player.lastInputAt = null;
  }
}

function detectBinary(candidates) {
  for (const candidate of candidates) {
    if (candidate.startsWith("/") && spawnSync("test", ["-x", candidate]).status === 0) {
      return candidate;
    }

    const result = spawnSync("which", [candidate], { encoding: "utf8" });
    if (result.status === 0) {
      return result.stdout.trim() || null;
    }
  }
  return null;
}

function resolveMupenUnavailableReason() {
  const missing = [];
  if (!mupenBinary) {
    missing.push("mupen64plus");
  }
  if (!xvfbBinary) {
    missing.push("Xvfb");
  }
  if (!xdotoolBinary) {
    missing.push("xdotool");
  }
  if (!pulseaudioBinary || !pactlBinary) {
    missing.push("PulseAudio");
  }
  if (!ffmpegBinary) {
    missing.push("ffmpeg");
  }
  if (!selectedMupenProfile) {
    missing.push("plugin de video compatible (preferentemente mupen64plus-video-z64 + mupen64plus-rsp-z64)");
  }
  return missing.length ? `Faltan dependencias del backend real: ${missing.join(", ")}.` : null;
}

function detectMupenPluginProfile() {
  for (const profile of mupenPluginProfiles) {
    if (pluginExists(profile.videoPlugin) && pluginExists(profile.rspPlugin)) {
      return profile;
    }
  }
  return null;
}

function pluginExists(fileName) {
  return spawnSync("test", ["-f", path.join(pluginDir, fileName)]).status === 0;
}

function detectUinputDevicePath() {
  for (const candidate of ["/dev/uinput", "/dev/input/uinput"]) {
    if (spawnSync("test", ["-r", candidate]).status === 0 && spawnSync("test", ["-w", candidate]).status === 0) {
      return candidate;
    }
  }
  return null;
}

function getRoomFromMediaUrl(requestUrl, suffix) {
  const escaped = suffix.replace(".", "\\.");
  const match = requestUrl.pathname.match(new RegExp(`^/api/rooms/([A-Z0-9]{5})/${escaped}$`));
  if (!match) {
    return null;
  }
  return rooms.get(match[1]) ?? null;
}

function writeMjpegFrame(response, frameBuffer) {
  response.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${frameBuffer.length}\r\n\r\n`);
  response.write(frameBuffer);
  response.write("\r\n");
}

function isBackendAvailable(backendId) {
  const backend = backendCatalog.find((entry) => entry.id === backendId);
  return Boolean(backend?.available);
}

function backendErrorMessage(backendId) {
  const backend = backendCatalog.find((entry) => entry.id === backendId);
  return backend?.reason ?? "Backend no disponible.";
}

function decodeHeaderValue(value) {
  if (typeof value !== "string") {
    return "";
  }
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function createRoomEngine(room) {
  switch (room.settings.backendId) {
    case "mupen64plus":
      return new Mupen64PlusAuthoritativeEngine(room);
    case "demo-authoritative":
    default:
      return new DemoAuthoritativeEngine(room);
  }
}

class DemoAuthoritativeEngine {
  constructor(room) {
    this.room = room;
    this.frame = 0;
    this.width = 960;
    this.height = 540;
    this.players = [];
  }

  start({ playersCount }) {
    this.frame = 0;
    this.players = createKartPlayers(playersCount);
  }

  step(frame, frameInputs) {
    this.frame = frame;
    for (let index = 0; index < this.players.length; index += 1) {
      applyInputToPlayer(this.players[index], frameInputs[index]);
    }

    return {
      frame,
      svg: renderAuthoritativeSvg(this.width, this.height, this.players, frame, this.room),
      hud: {
        backendId: this.room.settings.backendId,
        inputDelayFrames: this.room.settings.inputDelayFrames
      }
    };
  }

  stop() {}
}

class Mupen64PlusAuthoritativeEngine {
  constructor(room) {
    this.room = room;
    this.renderer = selectedMupenProfile;
    this.useVirtualGamepads = Boolean(pythonBinary && uinputDevicePath);
    this.display = null;
    this.workDir = null;
    this.configDir = null;
    this.configPath = null;
    this.xvfb = null;
    this.emulator = null;
    this.videoFfmpeg = null;
    this.audioFfmpeg = null;
    this.windowId = null;
    this.currentInputs = [createNeutralInput(), createNeutralInput()];
    this.pendingTimers = new Set();
    this.virtualGamepads = [];
    this.onVideoFrame = null;
    this.onAudioChunk = null;
    this.onExit = null;
    this.pulseModuleId = null;
    this.pulseSinkName = `n64_sink_${room.code.toLowerCase()}_${randomBytes(3).toString("hex")}`;
    this.videoBuffer = Buffer.alloc(0);
    this.alive = false;
    this.videoReady = false;
    this.videoReadyTimer = null;
  }

  async start({ rom, onVideoFrame, onAudioChunk, onExit }) {
    if (!mupenBinary || !xvfbBinary || !xdotoolBinary || !pulseaudioBinary || !pactlBinary || !ffmpegBinary || !this.renderer) {
      throw new Error(resolveMupenUnavailableReason() ?? "Backend Mupen64Plus no disponible.");
    }

    this.onVideoFrame = onVideoFrame;
    this.onAudioChunk = onAudioChunk;
    this.onExit = onExit;
    this.alive = true;
    this.workDir = path.join(tmpdir(), `n64-stream-${this.room.code.toLowerCase()}-${Date.now()}`);
    this.configDir = path.join(this.workDir, "config");
    this.configPath = path.join(this.configDir, "mupen64plus.cfg");
    this.display = await allocateDisplay();

    await mkdir(this.configDir, { recursive: true });
    await ensurePulseServer();
    this.pulseModuleId = await loadPulseNullSink(this.pulseSinkName);
    await createMupenConfig(this.configDir);
    if (this.useVirtualGamepads) {
      this.virtualGamepads = await startVirtualGamepads(this.room.code);
      await sleep(500);
    }
    await patchMupenConfig(this.configPath, {
      videoPlugin: this.renderer.videoPlugin,
      audioPlugin: "mupen64plus-audio-sdl.so",
      inputPlugin: "mupen64plus-input-sdl.so",
      rspPlugin: this.renderer.rspPlugin,
      additions: buildMupenConfigOverrides({
        inputMode: this.useVirtualGamepads ? "virtual-gamepad" : "keyboard"
      })
    });

    this.xvfb = spawn(xvfbBinary, [this.display, "-screen", "0", "640x480x24", "-nolisten", "tcp"], {
      stdio: ["ignore", "ignore", "pipe"]
    });
    this.xvfb.stderr.on("data", () => {});
    this.xvfb.on("exit", () => {
      if (this.alive) {
        this.onExit?.("Xvfb termino inesperadamente.");
      }
    });

    await sleep(600);

    const emulatorArgs = [
      "--windowed",
      "--resolution",
      "640x480",
      "--noosd",
      "--configdir",
      this.configDir,
      "--plugindir",
      pluginDir,
      "--datadir",
      dataDir,
      "--gfx",
      this.renderer.videoPlugin,
      "--audio",
      "mupen64plus-audio-sdl.so",
      "--input",
      "mupen64plus-input-sdl.so",
      "--rsp",
      this.renderer.rspPlugin
    ];
    if (mupenVerbose) {
      emulatorArgs.push("--verbose");
    }
    emulatorArgs.push(rom.path);

    this.emulator = spawn(
      mupenBinary,
      emulatorArgs,
      {
        env: {
          ...process.env,
          DISPLAY: this.display,
          SDL_AUDIODRIVER: "pulseaudio",
          PULSE_SINK: this.pulseSinkName
        },
        stdio: ["ignore", "pipe", "pipe"]
      }
    );

    let bootLog = "";
    const pumpBootLog = (chunk) => {
      const text = chunk.toString("utf8");
      bootLog += text;
      if (bootLog.length > 4000) {
        bootLog = bootLog.slice(-4000);
      }
      if (mupenVerbose) {
        for (const line of text.split("\n").map((entry) => entry.trim()).filter(Boolean)) {
          if (/controller|keyboard|joystick|plugged|auto-config|manual config/i.test(line)) {
            console.log(`[mupen64plus:${this.room.code}] ${line}`);
          }
        }
      }
    };
    this.emulator.stdout.on("data", (chunk) => {
      pumpBootLog(chunk);
    });
    this.emulator.stderr.on("data", (chunk) => {
      pumpBootLog(chunk);
    });
    this.emulator.on("exit", (code) => {
      if (this.alive) {
        const reason = code === 0 ? "Mupen64Plus termino la sesion." : `Mupen64Plus salio con codigo ${code}. ${bootLog.trim()}`;
        this.onExit?.(reason.trim());
      }
    });

    this.windowId = await waitForWindowId(this.display);
    await prepareWindow(this.display, this.windowId);
    await sleep(400);

    this.videoFfmpeg = spawn(
      ffmpegBinary,
      [
        "-loglevel",
        "error",
        "-f",
        "x11grab",
        "-framerate",
        "60",
        "-draw_mouse",
        "0",
        "-video_size",
        "640x480",
        "-i",
        `${this.display}.0+0,0`,
        "-vf",
        "fps=60",
        "-q:v",
        "7",
        "-f",
        "mjpeg",
        "pipe:1"
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    this.videoFfmpeg.stdout.on("data", (chunk) => this.handleVideoBytes(chunk));
    this.videoFfmpeg.stderr.on("data", () => {});
    this.videoReadyTimer = setTimeout(() => {
      if (this.alive && !this.videoReady) {
        this.onExit?.("El backend real no entrego frames de video. Es probable que el plugin grafico no este renderizando en Xvfb.");
      }
    }, 8000);

    this.audioFfmpeg = spawn(
      ffmpegBinary,
      [
        "-loglevel",
        "error",
        "-f",
        "pulse",
        "-i",
        `${this.pulseSinkName}.monitor`,
        "-ac",
        "2",
        "-ar",
        "44100",
        "-b:a",
        "128k",
        "-f",
        "mp3",
        "pipe:1"
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    this.audioFfmpeg.stdout.on("data", (chunk) => {
      this.onAudioChunk?.(chunk);
    });
    this.audioFfmpeg.stderr.on("data", () => {});
  }

  applyInputState(playerIndex, inputState, delayFrames) {
    const delayMs = Math.max(0, delayFrames) * frameMs;
    const timer = setTimeout(async () => {
      this.pendingTimers.delete(timer);
      if (!this.alive) {
        return;
      }
      const previous = this.currentInputs[playerIndex] ?? createNeutralInput();
      const next = cloneInputState(inputState);
      const changes = [];

      if (this.useVirtualGamepads) {
        const pad = this.virtualGamepads[playerIndex];
        if (pad) {
          if (inputDebug) {
            for (const button of KNOWN_BUTTONS) {
              if (previous[button] !== next[button]) {
                console.log(
                  `[input:${this.room.code}] P${playerIndex + 1} ${button}=${next[button] ? "down" : "up"} via virtual-gamepad`
                );
              }
            }
          }
          changes.push(
            pad.sendState(next).catch((error) => {
              this.onExit?.(error instanceof Error ? error.message : "No se pudo actualizar el gamepad virtual.");
            })
          );
        }
      } else {
        const mapping = PLAYER_KEY_MAP[playerIndex] ?? PLAYER_KEY_MAP[0];
        for (const [button, keyName] of Object.entries(mapping)) {
          if (previous[button] === next[button]) {
            continue;
          }
          if (inputDebug) {
            console.log(
              `[input:${this.room.code}] P${playerIndex + 1} ${button}=${next[button] ? "down" : "up"} via ${keyName}`
            );
          }
          changes.push(
            sendWindowKey(this.display, this.windowId, keyName, next[button] ? "keydown" : "keyup").catch((error) => {
              this.onExit?.(error instanceof Error ? error.message : "No se pudo inyectar input.");
            })
          );
        }
      }

      this.currentInputs[playerIndex] = next;
      await Promise.all(changes);
    }, delayMs);

    this.pendingTimers.add(timer);
  }

  handleVideoBytes(chunk) {
    this.videoBuffer = Buffer.concat([this.videoBuffer, chunk]);

    while (true) {
      const start = this.videoBuffer.indexOf(Buffer.from([0xff, 0xd8]));
      if (start === -1) {
        if (this.videoBuffer.length > 2 * 1024 * 1024) {
          this.videoBuffer = Buffer.alloc(0);
        }
        return;
      }

      const end = this.videoBuffer.indexOf(Buffer.from([0xff, 0xd9]), start + 2);
      if (end === -1) {
        if (start > 0) {
          this.videoBuffer = this.videoBuffer.subarray(start);
        }
        return;
      }

      const frame = this.videoBuffer.subarray(start, end + 2);
      this.videoBuffer = this.videoBuffer.subarray(end + 2);
      this.videoReady = true;
      this.onVideoFrame?.(frame);
    }
  }

  stop() {
    this.alive = false;
    for (const timer of this.pendingTimers) {
      clearTimeout(timer);
    }
    this.pendingTimers.clear();
    if (this.videoReadyTimer) {
      clearTimeout(this.videoReadyTimer);
    }

    const releaseOps = [];
    if (!this.useVirtualGamepads) {
      for (let playerIndex = 0; playerIndex < this.currentInputs.length; playerIndex += 1) {
        const mapping = PLAYER_KEY_MAP[playerIndex] ?? PLAYER_KEY_MAP[0];
        const state = this.currentInputs[playerIndex] ?? createNeutralInput();
        for (const [button, keyName] of Object.entries(mapping)) {
          if (state[button]) {
            releaseOps.push(sendWindowKey(this.display, this.windowId, keyName, "keyup").catch(() => {}));
          }
        }
      }
    }
    void Promise.all(releaseOps);

    stopProcess(this.audioFfmpeg);
    stopProcess(this.videoFfmpeg);
    stopProcess(this.emulator);
    stopProcess(this.xvfb);
    for (const pad of this.virtualGamepads) {
      pad.stop();
    }
    if (this.pulseModuleId) {
      void unloadPulseNullSink(this.pulseModuleId);
    }
    if (this.workDir) {
      void rm(this.workDir, { recursive: true, force: true });
    }
  }
}

function createKartPlayers(playersCount) {
  return Array.from({ length: playersCount }, (_, index) => ({
    label: `P${index + 1}`,
    color: index === 0 ? "#ff8f3f" : "#4fd1c5",
    x: 240 + index * 120,
    y: 250 + index * 40,
    angle: 0,
    speed: 0
  }));
}

function applyInputToPlayer(player, input) {
  if (!input) {
    return;
  }

  if (input.left) {
    player.angle -= 0.06 * (player.speed >= 0 ? 1 : -1);
  }
  if (input.right) {
    player.angle += 0.06 * (player.speed >= 0 ? 1 : -1);
  }
  if (input.up || input.a) {
    player.speed += 0.12;
  }
  if (input.down) {
    player.speed -= 0.1;
  }
  if (input.b) {
    player.speed *= 0.94;
  }
  if (input.z) {
    player.speed += 0.02;
  }

  player.speed *= 0.985;
  player.speed = clamp(player.speed, -2.2, 4.8);
  player.x += Math.cos(player.angle) * player.speed;
  player.y += Math.sin(player.angle) * player.speed;

  if (player.x < 130) {
    player.x = 130;
    player.speed *= -0.3;
  }
  if (player.x > 830) {
    player.x = 830;
    player.speed *= -0.3;
  }
  if (player.y < 120) {
    player.y = 120;
    player.speed *= -0.3;
  }
  if (player.y > 430) {
    player.y = 430;
    player.speed *= -0.3;
  }
}

function renderAuthoritativeSvg(width, height, players, frame, room) {
  return `
    <svg viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Authoritative room stream">
      <defs>
        <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#162319" />
          <stop offset="100%" stop-color="#0b0c0a" />
        </linearGradient>
      </defs>
      <rect width="${width}" height="${height}" fill="url(#bg)" />
      <g opacity="0.08" stroke="#fff">
        ${Array.from({ length: Math.ceil(height / 36) }, (_, index) => `<line x1="0" y1="${index * 36}" x2="${width}" y2="${index * 36}" />`).join("")}
        ${Array.from({ length: Math.ceil(width / 36) }, (_, index) => `<line x1="${index * 36}" y1="0" x2="${index * 36}" y2="${height}" />`).join("")}
      </g>
      <rect x="110" y="100" width="${width - 220}" height="${height - 180}" fill="#2d402e" />
      <rect x="220" y="190" width="${width - 440}" height="${height - 360}" fill="#162319" />
      <rect x="160" y="145" width="${width - 320}" height="${height - 270}" fill="none" stroke="rgba(255,255,255,0.28)" stroke-width="8" />
      <rect x="270" y="235" width="${width - 540}" height="${height - 450}" fill="none" stroke="rgba(255,255,255,0.18)" stroke-width="8" />
      <rect x="160" y="265" width="26" height="64" fill="rgba(255,255,255,0.22)" />
      ${players
        .map((player) => {
          const degrees = (player.angle * 180) / Math.PI;
          return `
            <g transform="translate(${player.x} ${player.y}) rotate(${degrees})">
              <rect x="-20" y="-12" width="40" height="24" rx="4" fill="${player.color}" />
              <rect x="2" y="-10" width="10" height="20" rx="2" fill="#111" />
              <text x="-10" y="-18" fill="#fff" font-size="12" font-family="IBM Plex Sans, sans-serif">${player.label}</text>
            </g>
          `;
        })
        .join("")}
      <text x="24" y="34" fill="#f5ead3" font-size="18" font-family="IBM Plex Sans, sans-serif">Frame ${frame}</text>
      <text x="24" y="58" fill="#c0b08f" font-size="14" font-family="IBM Plex Sans, sans-serif">${escapeXml(room.rom?.name ?? "no-rom")} · ${escapeXml(room.settings.backendId)}</text>
    </svg>
  `.trim();
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function stopProcess(child) {
  if (!child || child.killed) {
    return;
  }
  child.kill("SIGTERM");
}

async function shutdownServer(signal) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  console.log(`Shutting down authoritative lab (${signal})...`);

  for (const room of rooms.values()) {
    if (room.session) {
      abortSession(room, "Servidor detenido.", { emitUpdate: false });
    }
  }

  for (const client of clients.values()) {
    client.closed = true;
    client.socket.destroy();
  }

  await new Promise((resolve) => server.close(resolve));
  process.exit(0);
}

async function createMupenConfig(configDir) {
  await execFileAsync(
    mupenBinary,
    ["--configdir", configDir, "--plugindir", pluginDir, "--datadir", dataDir],
    {
      env: process.env,
      timeout: 4000
    }
  ).catch(() => {});
}

async function patchMupenConfig(configPath, plugins) {
  let content = await readFile(configPath, "utf8");
  content = content.replace('PluginDir = "./"', `PluginDir = "${pluginDir}"`);
  content = content.replace(/VideoPlugin = ".*"/, `VideoPlugin = "${plugins.videoPlugin}"`);
  content = content.replace(/AudioPlugin = ".*"/, `AudioPlugin = "${plugins.audioPlugin}"`);
  content = content.replace(/InputPlugin = ".*"/, `InputPlugin = "${plugins.inputPlugin}"`);
  content = content.replace(/RspPlugin = ".*"/, `RspPlugin = "${plugins.rspPlugin}"`);
  content += `\n${plugins.additions.trim()}\n`;
  await writeFile(configPath, content);
}

function buildMupenConfigOverrides(options = {}) {
  return options.inputMode === "virtual-gamepad" ? buildVirtualGamepadConfigOverrides() : buildKeyboardConfigOverrides();
}

function buildVirtualGamepadConfigOverrides() {
  return `
[Input-SDL-Control1]
mode = 2
plugged = True
plugin = 2
mouse = False

[Input-SDL-Control2]
mode = 2
plugged = True
plugin = 2
mouse = False
  `;
}

function buildKeyboardConfigOverrides() {
  return `
[Input-SDL-Control1]
mode = 0
device = -1
plugged = True
plugin = 2
mouse = False
DPad R = key(100)
DPad L = key(97)
DPad D = key(115)
DPad U = key(119)
Start = key(13)
Z Trig = key(122)
B Button = key(306)
A Button = key(304)
C Button R = key(108)
C Button L = key(106)
C Button D = key(107)
C Button U = key(105)
R Trig = key(99)
L Trig = key(120)
Mempak switch = key(44)
Rumblepak switch = key(46)
X Axis = key(276,275)
Y Axis = key(273,274)

[Input-SDL-Control2]
mode = 0
device = -1
plugged = True
plugin = 2
mouse = False
DPad R = key(104)
DPad L = key(102)
DPad D = key(103)
DPad U = key(116)
Start = key(121)
Z Trig = key(117)
B Button = key(111)
A Button = key(112)
C Button R = key(54)
C Button L = key(52)
C Button D = key(53)
C Button U = key(56)
R Trig = key(93)
L Trig = key(91)
Mempak switch = key(59)
Rumblepak switch = key(39)
X Axis = key(106,108)
Y Axis = key(105,107)
  `;
}

class VirtualGamepadController {
  constructor(roomCode, playerIndex) {
    this.roomCode = roomCode;
    this.playerIndex = playerIndex;
    this.child = null;
  }

  async start() {
    if (!pythonBinary || !uinputDevicePath) {
      throw new Error("No hay soporte uinput disponible para gamepads virtuales.");
    }

    this.child = spawn(
      pythonBinary,
      [virtualGamepadHelperPath, "--uinput", uinputDevicePath, "--name", "Linux: Microsoft X-Box 360 pad"],
      {
        stdio: ["pipe", "pipe", "pipe"]
      }
    );

    this.child.stderr.on("data", (chunk) => {
      const message = chunk.toString("utf8").trim();
      if (message) {
        console.log(`[uinput:${this.roomCode}:P${this.playerIndex + 1}] ${message}`);
      }
    });

    await new Promise((resolve, reject) => {
      let settled = false;
      const onData = (chunk) => {
        const text = chunk.toString("utf8");
        if (text.includes("READY")) {
          settled = true;
          this.child.stdout.off("data", onData);
          resolve();
        }
      };
      this.child.stdout.on("data", onData);
      this.child.once("exit", (code) => {
        if (!settled) {
          reject(new Error(`El gamepad virtual P${this.playerIndex + 1} termino antes de iniciar (codigo ${code ?? "?"}).`));
        }
      });
      this.child.once("error", reject);
    });
  }

  async sendState(state) {
    if (!this.child?.stdin || this.child.killed) {
      return;
    }
    await new Promise((resolve, reject) => {
      this.child.stdin.write(`${JSON.stringify({ type: "state", state })}\n`, (error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }

  stop() {
    if (!this.child) {
      return;
    }
    this.child.stdin.write(`${JSON.stringify({ type: "stop" })}\n`, () => {});
    stopProcess(this.child);
    this.child = null;
  }
}

async function startVirtualGamepads(roomCode) {
  const controllers = [new VirtualGamepadController(roomCode, 0), new VirtualGamepadController(roomCode, 1)];
  try {
    for (const controller of controllers) {
      await controller.start();
    }
    console.log(`[uinput:${roomCode}] 2 gamepads virtuales listos en ${uinputDevicePath}`);
    return controllers;
  } catch (error) {
    for (const controller of controllers) {
      controller.stop();
    }
    throw error;
  }
}

async function allocateDisplay() {
  for (let index = 90; index < 140; index += 1) {
    const socketPath = `/tmp/.X11-unix/X${index}`;
    const probe = spawnSync("test", ["!", "-e", socketPath]);
    if (probe.status === 0) {
      return `:${index}`;
    }
  }
  throw new Error("No se encontro un display libre para Xvfb.");
}

async function ensurePulseServer() {
  const check = spawnSync(pulseaudioBinary, ["--check"]);
  if (check.status === 0) {
    return;
  }
  const start = spawnSync(pulseaudioBinary, ["--start", "--exit-idle-time=-1"], { encoding: "utf8" });
  if (start.status !== 0) {
    throw new Error(`No se pudo iniciar PulseAudio: ${start.stderr || start.stdout}`.trim());
  }
}

async function loadPulseNullSink(sinkName) {
  const { stdout } = await execFileAsync(pactlBinary, [
    "load-module",
    "module-null-sink",
    `sink_name=${sinkName}`,
    `sink_properties=device.description=${sinkName}`
  ]);
  return stdout.trim();
}

async function unloadPulseNullSink(moduleId) {
  await execFileAsync(pactlBinary, ["unload-module", String(moduleId)]).catch(() => {});
}

async function waitForWindowId(display) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 15000) {
    try {
      const { stdout } = await execFileAsync(
        xdotoolBinary,
        ["search", "--name", "Mupen64Plus"],
        { env: { ...process.env, DISPLAY: display } }
      );
      const windowId = stdout
        .trim()
        .split(/\s+/)
        .find(Boolean);
      if (windowId) {
        return windowId;
      }
    } catch {}
    await sleep(250);
  }
  throw new Error("No aparecio la ventana de Mupen64Plus en Xvfb.");
}

async function focusWindow(display, windowId) {
  await execFileAsync(
    xdotoolBinary,
    ["windowactivate", "--sync", windowId],
    { env: { ...process.env, DISPLAY: display } }
  ).catch(() => {});
}

async function prepareWindow(display, windowId) {
  await focusWindow(display, windowId);
  await execFileAsync(
    xdotoolBinary,
    ["windowsize", windowId, "640", "480"],
    { env: { ...process.env, DISPLAY: display } }
  ).catch(() => {});
  await execFileAsync(
    xdotoolBinary,
    ["windowmove", windowId, "0", "0"],
    { env: { ...process.env, DISPLAY: display } }
  ).catch(() => {});
  await execFileAsync(
    xdotoolBinary,
    ["windowraise", windowId],
    { env: { ...process.env, DISPLAY: display } }
  ).catch(() => {});
}

async function sendWindowKey(display, windowId, keyName, action) {
  if (!windowId || !display) {
    return;
  }
  await execFileAsync(
    xdotoolBinary,
    [action, "--window", windowId, keyName],
    { env: { ...process.env, DISPLAY: display } }
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const PLAYER_KEY_MAP = [
  {
    up: "Up",
    down: "Down",
    left: "Left",
    right: "Right",
    a: "Shift_L",
    b: "Control_L",
    z: "z",
    start: "Return",
    l: "x",
    r: "c"
  },
  {
    up: "i",
    down: "k",
    left: "j",
    right: "l",
    a: "p",
    b: "o",
    z: "u",
    start: "y",
    l: "bracketleft",
    r: "bracketright"
  }
];
