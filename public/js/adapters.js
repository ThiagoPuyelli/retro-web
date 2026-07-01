export function createDemoCore() {
  return new DemoCore();
}

export function createRetroArchBridge() {
  return new RetroArchBridge();
}

class DemoCore {
  constructor() {
    this.container = null;
    this.canvas = null;
    this.ctx = null;
    this.statusEl = null;
    this.players = [];
    this.frame = 0;
  }

  async mount(container, statusEl) {
    this.container = container;
    this.statusEl = statusEl;
    container.replaceChildren();

    this.canvas = document.createElement("canvas");
    this.canvas.className = "demo-stage";
    this.canvas.width = 960;
    this.canvas.height = 540;
    this.canvas.style.width = "100%";
    this.canvas.style.height = "100%";
    this.ctx = this.canvas.getContext("2d");
    container.append(this.canvas);
    this.setStatus("Demo core listo. Carga una ROM local para habilitar ready y probar el netplay.");
    this.render();
  }

  async loadRom(romBuffer, romMeta) {
    this.romMeta = romMeta;
    this.setStatus(`ROM local cargada: ${romMeta.name} (${formatBytes(romMeta.size)})`);
  }

  startSession({ playerIndex, playersCount, delayFrames }) {
    this.players = createPlayers(playersCount, playerIndex);
    this.frame = 0;
    this.setStatus(`Sesion iniciada. Delay buffer: ${delayFrames} frames.`);
    this.render();
  }

  applyFrame(frame, frameStates) {
    this.frame = frame;
    for (let index = 0; index < this.players.length; index += 1) {
      applyInputToPlayer(this.players[index], frameStates[index]);
    }
    this.render();
  }

  stopSession(reason) {
    this.setStatus(`Sesion detenida: ${reason}.`);
  }

  destroy() {
    this.container?.replaceChildren();
  }

  setStatus(message) {
    if (this.statusEl) {
      this.statusEl.textContent = message;
    }
  }

  render() {
    if (!this.ctx || !this.canvas) {
      return;
    }

    const ctx = this.ctx;
    const { width, height } = this.canvas;
    ctx.clearRect(0, 0, width, height);

    ctx.fillStyle = "#162319";
    ctx.fillRect(0, 0, width, height);

    ctx.fillStyle = "rgba(255,255,255,0.05)";
    for (let row = 0; row < height; row += 36) {
      ctx.fillRect(0, row, width, 1);
    }
    for (let column = 0; column < width; column += 36) {
      ctx.fillRect(column, 0, 1, height);
    }

    drawTrack(ctx, width, height);

    for (const player of this.players) {
      drawKart(ctx, player);
    }

    ctx.fillStyle = "#f5ead3";
    ctx.font = "18px IBM Plex Sans, sans-serif";
    ctx.fillText(`Frame ${this.frame}`, 24, 34);
  }
}

class RetroArchBridge {
  constructor() {
    this.container = null;
    this.statusEl = null;
    this.activeBridge = null;
  }

  async mount(container, statusEl) {
    this.container = container;
    this.statusEl = statusEl;
    container.replaceChildren();

    try {
      const module = await import("/vendor/retroarch/bridge.js");
      if (typeof module.createRetroArchBridge === "function") {
        this.activeBridge = module.createRetroArchBridge();
        await this.activeBridge.mount(container, statusEl);
        return;
      }
    } catch {
      this.activeBridge = null;
    }

    const wrapper = document.createElement("div");
    wrapper.className = "retroarch-placeholder";
    wrapper.innerHTML = `
      <div class="retroarch-card">
        <h3>RetroArch bridge no instalado</h3>
        <p>La parte de netplay ya esta operativa. Para enchufar un core real, agrega un bridge en
        <code>public/vendor/retroarch/bridge.js</code>.</p>
        <ul>
          <li>Debe exportar <code>createRetroArchBridge()</code>.</li>
          <li>El bridge debe implementar <code>mount</code>, <code>loadRom</code>, <code>startSession</code>,
          <code>applyFrame</code> y <code>stopSession</code>.</li>
          <li>La ROM sigue cargandose localmente desde el navegador; no pasa por el servidor.</li>
        </ul>
      </div>
    `;
    container.append(wrapper);
    this.setStatus("Bridge RetroArch ausente. Usa el demo core o instala assets reales.");
  }

  async loadRom(romBuffer, romMeta) {
    if (this.activeBridge?.loadRom) {
      await this.activeBridge.loadRom(romBuffer, romMeta);
      return;
    }
    this.setStatus(`ROM lista para bridge RetroArch: ${romMeta.name}`);
  }

  startSession(session) {
    if (this.activeBridge?.startSession) {
      this.activeBridge.startSession(session);
      return;
    }
    this.setStatus(`Sesion preparada para RetroArch bridge. Session ${session.sessionId}.`);
  }

  applyFrame(frame, frameStates) {
    if (this.activeBridge?.applyFrame) {
      this.activeBridge.applyFrame(frame, frameStates);
    }
  }

  stopSession(reason) {
    if (this.activeBridge?.stopSession) {
      this.activeBridge.stopSession(reason);
      return;
    }
    this.setStatus(`Sesion detenida: ${reason}.`);
  }

  destroy() {
    if (this.activeBridge?.destroy) {
      this.activeBridge.destroy();
    }
    this.container?.replaceChildren();
  }

  setStatus(message) {
    if (this.statusEl) {
      this.statusEl.textContent = message;
    }
  }
}

function createPlayers(playersCount, localPlayerIndex) {
  return Array.from({ length: playersCount }, (_, index) => ({
    color: index === localPlayerIndex ? "#ffd166" : index === 0 ? "#ff8f3f" : "#4fd1c5",
    x: 240 + index * 100,
    y: 250 + index * 30,
    angle: 0,
    speed: 0,
    label: `P${index + 1}`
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

  if (input.up) {
    player.speed += 0.13;
  }
  if (input.down) {
    player.speed -= 0.11;
  }
  if (input.a) {
    player.speed += 0.05;
  }
  if (input.b) {
    player.speed *= 0.94;
  }

  player.speed *= 0.985;
  player.speed = clamp(player.speed, -2.4, 4.6);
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

function drawTrack(ctx, width, height) {
  ctx.fillStyle = "#2d402e";
  ctx.fillRect(110, 100, width - 220, height - 180);
  ctx.clearRect(220, 190, width - 440, height - 360);

  ctx.strokeStyle = "rgba(255,255,255,0.2)";
  ctx.lineWidth = 8;
  ctx.strokeRect(160, 145, width - 320, height - 270);
  ctx.strokeRect(270, 235, width - 540, height - 450);

  ctx.fillStyle = "rgba(255,255,255,0.22)";
  ctx.fillRect(160, 265, 26, 64);
}

function drawKart(ctx, player) {
  ctx.save();
  ctx.translate(player.x, player.y);
  ctx.rotate(player.angle);

  ctx.fillStyle = player.color;
  ctx.fillRect(-20, -12, 40, 24);
  ctx.fillStyle = "#111";
  ctx.fillRect(2, -10, 10, 20);
  ctx.fillStyle = "#fff";
  ctx.font = "12px IBM Plex Sans, sans-serif";
  ctx.fillText(player.label, -10, -18);
  ctx.restore();
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function formatBytes(bytes) {
  if (!bytes) {
    return "0 B";
  }
  const units = ["B", "KB", "MB", "GB"];
  const power = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** power).toFixed(power === 0 ? 0 : 2)} ${units[power]}`;
}
