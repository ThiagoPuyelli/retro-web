const KNOWN_BUTTONS = ["up", "down", "left", "right", "a", "b", "z", "start", "l", "r"];

export function createNeutralInput() {
  return {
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
  };
}

export function cloneInputState(input) {
  const clone = createNeutralInput();
  for (const key of KNOWN_BUTTONS) {
    clone[key] = Boolean(input?.[key]);
  }
  return clone;
}

export class NetplayConnection extends EventTarget {
  constructor(url) {
    super();
    this.url = url;
    this.ws = null;
    this.serverOffsetMs = 0;
    this.pingMs = null;
    this.clockSyncHandle = null;
  }

  async connect() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return;
    }

    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;

      ws.addEventListener("open", () => {
        this.dispatchStatus("connected");
        this.startClockSync();
        resolve();
      });

      ws.addEventListener("message", (event) => this.handleMessage(event.data));
      ws.addEventListener("error", (event) => {
        this.dispatchStatus("error");
        reject(event);
      });

      ws.addEventListener("close", () => {
        this.stopClockSync();
        this.dispatchStatus("closed");
      });
    });
  }

  send(type, payload = {}) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    this.ws.send(JSON.stringify({ type, ...payload }));
  }

  getServerNow() {
    return Date.now() + this.serverOffsetMs;
  }

  dispatchStatus(status) {
    this.dispatchEvent(new CustomEvent("status", { detail: { status } }));
  }

  handleMessage(raw) {
    const message = JSON.parse(raw);

    if (message.type === "hello" && Number.isFinite(Number(message.serverTime))) {
      this.serverOffsetMs = Number(message.serverTime) - Date.now();
    }

    if (message.type === "sync-pong") {
      const clientSentAt = Number(message.clientSentAt);
      const serverTime = Number(message.serverTime);
      const receivedAt = Date.now();
      const roundTrip = receivedAt - clientSentAt;
      const estimatedOffset = serverTime - (clientSentAt + roundTrip / 2);
      this.serverOffsetMs = this.serverOffsetMs * 0.75 + estimatedOffset * 0.25;
      this.pingMs = Math.max(0, roundTrip);
      this.dispatchEvent(
        new CustomEvent("telemetry", {
          detail: {
            pingMs: this.pingMs,
            serverOffsetMs: this.serverOffsetMs
          }
        })
      );
    }

    this.dispatchEvent(new CustomEvent(message.type, { detail: message }));
  }

  startClockSync() {
    this.stopClockSync();
    const sync = () => this.send("sync-ping", { clientSentAt: Date.now() });
    sync();
    this.clockSyncHandle = window.setInterval(sync, 1500);
  }

  stopClockSync() {
    if (this.clockSyncHandle) {
      window.clearInterval(this.clockSyncHandle);
      this.clockSyncHandle = null;
    }
  }
}

export class DelayNetplaySession extends EventTarget {
  constructor({ connection, log }) {
    super();
    this.connection = connection;
    this.log = log;
    this.core = null;
    this.roomCode = null;
    this.playerIndex = null;
    this.playersCount = 2;
    this.delayFrames = 4;
    this.startAt = 0;
    this.sessionId = null;
    this.running = false;
    this.frameMs = 1000 / 60;
    this.simFrame = 0;
    this.sendFrameCursor = 0;
    this.stalls = 0;
    this.inputFrames = new Map();
    this.localInput = createNeutralInput();
    this.boundLoop = () => this.loop();
    this.boundKeyDown = (event) => this.handleKey(event, true);
    this.boundKeyUp = (event) => this.handleKey(event, false);
    this.keyboardAttached = false;
  }

  setCore(core) {
    this.core = core;
  }

  attachKeyboard(target = window) {
    if (this.keyboardAttached) {
      return;
    }
    target.addEventListener("keydown", this.boundKeyDown);
    target.addEventListener("keyup", this.boundKeyUp);
    this.keyboardAttached = true;
  }

  detachKeyboard(target = window) {
    if (!this.keyboardAttached) {
      return;
    }
    target.removeEventListener("keydown", this.boundKeyDown);
    target.removeEventListener("keyup", this.boundKeyUp);
    this.keyboardAttached = false;
  }

  start({ roomCode, playerIndex, playersCount, delayFrames, startAt, sessionId }) {
    this.stop("restart");
    this.roomCode = roomCode;
    this.playerIndex = playerIndex;
    this.playersCount = playersCount;
    this.delayFrames = delayFrames;
    this.startAt = startAt;
    this.sessionId = sessionId;
    this.running = true;
    this.simFrame = 0;
    this.sendFrameCursor = 0;
    this.stalls = 0;
    this.inputFrames = new Map();

    if (this.core?.startSession) {
      this.core.startSession({ roomCode, playerIndex, playersCount, delayFrames, startAt, sessionId });
    }

    this.dispatchTelemetry();
    window.requestAnimationFrame(this.boundLoop);
  }

  stop(reason = "stopped") {
    if (!this.running && reason !== "restart") {
      return;
    }
    this.running = false;
    this.inputFrames.clear();
    if (this.core?.stopSession) {
      this.core.stopSession(reason);
    }
    this.dispatchTelemetry();
  }

  receiveInputs(fromPlayerIndex, inputs) {
    for (const input of inputs) {
      this.storeInput(input.frame, fromPlayerIndex, input.state);
    }
  }

  handleKey(event, pressed) {
    if (shouldIgnoreKeyboardEvent(event)) {
      return;
    }

    const mappedButton = KEY_MAP[event.code];
    if (!mappedButton) {
      return;
    }

    event.preventDefault();
    this.localInput[mappedButton] = pressed;
  }

  loop() {
    if (!this.running) {
      return;
    }

    const targetFrame = Math.max(-1, Math.floor((this.connection.getServerNow() - this.startAt) / this.frameMs));
    const leadFrame = Math.max(targetFrame, 0) + this.delayFrames + 2;

    while (this.sendFrameCursor <= leadFrame) {
      const state = cloneInputState(this.localInput);
      this.storeInput(this.sendFrameCursor, this.playerIndex, state);
      this.connection.send("input-batch", {
        roomCode: this.roomCode,
        sessionId: this.sessionId,
        inputs: [{ frame: this.sendFrameCursor, state }]
      });
      this.sendFrameCursor += 1;
    }

    while (this.simFrame <= targetFrame) {
      if (!this.canSimulateFrame(this.simFrame)) {
        this.stalls += 1;
        break;
      }

      const frameStates = [];
      for (let index = 0; index < this.playersCount; index += 1) {
        frameStates.push(cloneInputState(this.inputFrames.get(this.simFrame)?.get(index)));
      }

      if (this.core?.applyFrame) {
        this.core.applyFrame(this.simFrame, frameStates);
      }

      this.inputFrames.delete(this.simFrame - 6);
      this.simFrame += 1;
    }

    this.dispatchTelemetry(targetFrame);
    window.requestAnimationFrame(this.boundLoop);
  }

  canSimulateFrame(frame) {
    const frameInputs = this.inputFrames.get(frame);
    if (!frameInputs) {
      return false;
    }

    for (let index = 0; index < this.playersCount; index += 1) {
      if (!frameInputs.has(index)) {
        return false;
      }
    }

    return true;
  }

  storeInput(frame, playerIndex, state) {
    if (!this.inputFrames.has(frame)) {
      this.inputFrames.set(frame, new Map());
    }
    this.inputFrames.get(frame).set(playerIndex, cloneInputState(state));
  }

  dispatchTelemetry(targetFrame = null) {
    this.dispatchEvent(
      new CustomEvent("telemetry", {
        detail: {
          simFrame: this.simFrame,
          targetFrame,
          stalls: this.stalls
        }
      })
    );
  }
}

function shouldIgnoreKeyboardEvent(event) {
  const active = document.activeElement;
  if (!active) {
    return false;
  }
  return active.matches("input, textarea, select");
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
