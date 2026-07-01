import { randomBytes, createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { Socket } from "node:net";
import path from "node:path";

const baseUrl = process.env.BASE_URL ?? "http://127.0.0.1:3100";
const romPath =
  process.argv[2] ?? "/home/thiagopuyelli/Escritorio/roms/Mario Kart 64 (E) (V1.1) [!].z64";

const wsUrl = new URL(baseUrl.replace(/^http/, "ws"));

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha1Base64(value) {
  return createHash("sha1").update(value).digest("base64");
}

function encodeFrame(payloadText) {
  const payload = Buffer.from(payloadText);
  const maskingKey = randomBytes(4);
  let header = null;

  if (payload.length < 126) {
    header = Buffer.from([0x81, 0x80 | payload.length]);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    throw new Error("Payload demasiado grande para el probe.");
  }

  const maskedPayload = Buffer.alloc(payload.length);
  for (let index = 0; index < payload.length; index += 1) {
    maskedPayload[index] = payload[index] ^ maskingKey[index % 4];
  }

  return Buffer.concat([header, maskingKey, maskedPayload]);
}

function decodeFrames(bufferState, onMessage) {
  while (bufferState.buffer.length >= 2) {
    const firstByte = bufferState.buffer[0];
    const secondByte = bufferState.buffer[1];
    const opcode = firstByte & 0x0f;
    let payloadLength = secondByte & 0x7f;
    let offset = 2;

    if (payloadLength === 126) {
      if (bufferState.buffer.length < 4) {
        return;
      }
      payloadLength = bufferState.buffer.readUInt16BE(2);
      offset = 4;
    } else if (payloadLength === 127) {
      throw new Error("Frames de 64 bits no soportados por el probe.");
    }

    if (bufferState.buffer.length < offset + payloadLength) {
      return;
    }

    const payload = bufferState.buffer.subarray(offset, offset + payloadLength);
    bufferState.buffer = bufferState.buffer.subarray(offset + payloadLength);

    if (opcode === 0x1) {
      onMessage(JSON.parse(payload.toString("utf8")));
    } else if (opcode === 0x8) {
      bufferState.closed = true;
      return;
    }
  }
}

class RawWsClient {
  constructor(label) {
    this.label = label;
    this.socket = new Socket();
    this.handshakeBuffer = Buffer.alloc(0);
    this.frameState = { buffer: Buffer.alloc(0), closed: false };
    this.events = [];
    this.clientId = null;
    this.room = null;
    this.ready = this.connect();
  }

  async connect() {
    await new Promise((resolve, reject) => {
      this.socket.once("error", reject);
      this.socket.connect(Number(wsUrl.port || 80), wsUrl.hostname, resolve);
    });

    const key = randomBytes(16).toString("base64");
    const request = [
      `GET ${wsUrl.pathname || "/"} HTTP/1.1`,
      `Host: ${wsUrl.host}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      "Sec-WebSocket-Version: 13",
      `Sec-WebSocket-Key: ${key}`,
      "\r\n"
    ].join("\r\n");

    await new Promise((resolve, reject) => {
      const onData = (chunk) => {
        this.handshakeBuffer = Buffer.concat([this.handshakeBuffer, chunk]);
        const marker = this.handshakeBuffer.indexOf("\r\n\r\n");
        if (marker === -1) {
          return;
        }

        const headerText = this.handshakeBuffer.subarray(0, marker).toString("utf8");
        const remainder = this.handshakeBuffer.subarray(marker + 4);
        this.handshakeBuffer = Buffer.alloc(0);

        if (!headerText.startsWith("HTTP/1.1 101")) {
          reject(new Error(`${this.label}: handshake invalido\n${headerText}`));
          return;
        }

        const acceptLine = headerText
          .split("\r\n")
          .find((line) => line.toLowerCase().startsWith("sec-websocket-accept:"));
        const acceptValue = acceptLine?.split(":").slice(1).join(":").trim();
        const expected = sha1Base64(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`);
        if (acceptValue !== expected) {
          reject(new Error(`${this.label}: Sec-WebSocket-Accept invalido.`));
          return;
        }

        this.socket.off("data", onData);
        this.socket.on("data", (data) => {
          this.frameState.buffer = Buffer.concat([this.frameState.buffer, data]);
          decodeFrames(this.frameState, (message) => this.onMessage(message));
        });

        if (remainder.length) {
          this.frameState.buffer = Buffer.concat([this.frameState.buffer, remainder]);
          decodeFrames(this.frameState, (message) => this.onMessage(message));
        }
        resolve();
      };

      this.socket.on("data", onData);
      this.socket.once("error", reject);
      this.socket.write(request);
    });
  }

  onMessage(message) {
    this.events.push(message);
    if (message.type === "hello") {
      this.clientId = message.clientId;
    }
    if (message.type === "joined-room" || message.type === "room-update") {
      this.room = message.room;
    }
    console.log(`[${this.label}] ${message.type}`, JSON.stringify(message));
  }

  send(type, payload = {}) {
    this.socket.write(encodeFrame(JSON.stringify({ type, ...payload })));
  }

  close() {
    this.socket.end();
  }
}

async function waitFor(predicate, timeoutMs, label) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const result = predicate();
    if (result) {
      return result;
    }
    await wait(100);
  }
  throw new Error(`Timeout esperando ${label}.`);
}

async function uploadRom(roomCode, clientId, filePath) {
  const romBuffer = await readFile(filePath);
  const sha256 = createHash("sha256").update(romBuffer).digest("hex");
  const response = await fetch(`${baseUrl}/api/rooms/${roomCode}/rom`, {
    method: "POST",
    headers: {
      "content-type": "application/octet-stream",
      "x-client-id": clientId,
      "x-rom-name": encodeURIComponent(path.basename(filePath)),
      "x-rom-sha256": encodeURIComponent(sha256)
    },
    body: romBuffer
  });
  const text = await response.text();
  console.log("[upload]", response.status, text);
  if (!response.ok) {
    throw new Error(`Fallo subida ROM: ${response.status}`);
  }
}

function extractJpegFrame(buffer) {
  const start = buffer.indexOf(Buffer.from([0xff, 0xd8]));
  if (start === -1) {
    return null;
  }
  const end = buffer.indexOf(Buffer.from([0xff, 0xd9]), start + 2);
  if (end === -1) {
    return null;
  }
  return buffer.subarray(start, end + 2);
}

async function captureFirstArtifacts(videoUrl, audioUrl) {
  const timestamp = Date.now();
  const jpegPath = `/tmp/n64-probe-${timestamp}.jpg`;
  const mp3Path = `/tmp/n64-probe-${timestamp}.mp3`;

  const videoResponse = await fetch(new URL(videoUrl, baseUrl));
  if (!videoResponse.ok) {
    throw new Error(`Video stream ${videoResponse.status}`);
  }

  const videoReader = videoResponse.body.getReader();
  let videoBuffer = Buffer.alloc(0);
  let jpeg = null;
  const videoDeadline = Date.now() + 15000;
  while (Date.now() < videoDeadline && !jpeg) {
    const { done, value } = await videoReader.read();
    if (done) {
      break;
    }
    videoBuffer = Buffer.concat([videoBuffer, Buffer.from(value)]);
    jpeg = extractJpegFrame(videoBuffer);
  }
  await videoReader.cancel().catch(() => {});

  if (!jpeg) {
    throw new Error("No llego ningun JPEG desde video.mjpeg.");
  }
  await writeFile(jpegPath, jpeg);

  const audioResponse = await fetch(new URL(audioUrl, baseUrl));
  if (!audioResponse.ok) {
    throw new Error(`Audio stream ${audioResponse.status}`);
  }

  const audioReader = audioResponse.body.getReader();
  let audioBytes = 0;
  const audioChunks = [];
  const audioDeadline = Date.now() + 8000;
  while (Date.now() < audioDeadline && audioBytes < 32768) {
    const { done, value } = await audioReader.read();
    if (done) {
      break;
    }
    audioChunks.push(Buffer.from(value));
    audioBytes += value.length;
  }
  await audioReader.cancel().catch(() => {});
  await writeFile(mp3Path, Buffer.concat(audioChunks));

  return {
    jpegPath,
    jpegBytes: jpeg.length,
    mp3Path,
    mp3Bytes: audioBytes
  };
}

async function tapInput(client, state, holdMs = 200) {
  client.send("input-state", {
    roomCode: client.room.code,
    state
  });
  await wait(holdMs);
  client.send("input-state", {
    roomCode: client.room.code,
    state: {
      up: false,
      down: false,
      left: false,
      right: false,
      a: false,
      b: false,
      z: false,
      start: false,
      l: false,
      r: false
    }
  });
}

const host = new RawWsClient("host");
const guest = new RawWsClient("guest");

try {
  await Promise.all([host.ready, guest.ready]);
  await waitFor(() => host.clientId && guest.clientId, 5000, "hello");

  host.send("create-room", {
    displayName: "Host",
    backendId: "mupen64plus",
    inputDelayFrames: 2
  });

  const roomCode = await waitFor(() => host.room?.code, 5000, "room code");
  guest.send("join-room", { displayName: "Guest", roomCode });
  await waitFor(() => host.room?.players?.length === 2 && guest.room?.players?.length === 2, 5000, "dos jugadores");

  await uploadRom(roomCode, host.clientId, romPath);
  await wait(400);
  host.send("ready", { ready: true });
  guest.send("ready", { ready: true });

  const sessionLive = await waitFor(
    () =>
      host.events.find((event) => event.type === "session-live") ??
      guest.events.find((event) => event.type === "session-live"),
    30000,
    "session-live"
  );

  await tapInput(host, { up: false, down: false, left: false, right: false, a: false, b: false, z: false, start: true, l: false, r: false });
  await wait(350);
  await tapInput(guest, { up: false, down: false, left: false, right: false, a: false, b: false, z: false, start: true, l: false, r: false });
  await wait(350);
  await tapInput(guest, { up: true, down: false, left: false, right: false, a: false, b: false, z: false, start: false, l: false, r: false });
  await wait(350);
  await tapInput(guest, { up: false, down: false, left: false, right: true, a: false, b: false, z: false, start: false, l: false, r: false });

  const artifacts = await captureFirstArtifacts(sessionLive.videoUrl, sessionLive.audioUrl);
  console.log("[artifacts]", JSON.stringify(artifacts));
} catch (error) {
  const aborted =
    host.events.find((event) => event.type === "session-aborted") ??
    guest.events.find((event) => event.type === "session-aborted");
  if (aborted) {
    console.error("[session-aborted]", JSON.stringify(aborted));
  }
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
} finally {
  host.close();
  guest.close();
  await wait(300);
}
