# N64 Authoritative Lab

Prototipo para experimentar con la opcion mas viable de netplay:

- una sola simulacion por sala
- inputs enviados por cada cliente al servidor
- stream autoritativo devuelto a ambos jugadores
- ROM subida por el host al servidor
- backend de emulacion intercambiable

## Que funciona ahora

- servidor HTTP + WebSocket sin dependencias externas
- salas de 2 jugadores con host y guest
- subida de ROM al servidor por `POST /api/rooms/:code/rom`
- `ready state` de ambos jugadores
- arranque sincronizado de sesion autoritativa
- backend demo autoritativo con stream SVG
- backend real `mupen64plus`
- stream de video MJPEG por `GET /api/rooms/:code/video.mjpeg`
- stream de audio MP3 por `GET /api/rooms/:code/audio.mp3`
- `input-state` con `inputDelayFrames` y `input-ack`

## Instalacion del stack real

```bash
sudo apt-get update
sudo apt-get install -y \
  ffmpeg \
  xvfb \
  xdotool \
  pulseaudio \
  pulseaudio-utils \
  x11-utils \
  libmupen64plus2 \
  libmupen64plus-dev \
  mupen64plus-ui-console \
  mupen64plus-data \
  mupen64plus-input-sdl \
  mupen64plus-audio-sdl \
  mupen64plus-rsp-hle \
  mupen64plus-video-rice \
  mupen64plus-video-z64 \
  mupen64plus-rsp-z64
```

## Dos jugadores reales en Mupen64Plus

El plugin `mupen64plus-input-sdl` no alcanza para exponer 2 controles usables solo con teclado. Para que P1 y P2 funcionen de verdad, el servidor ahora soporta 2 gamepads virtuales por `uinput`.

Preparacion minima del host:

```bash
sudo modprobe uinput
ls -l /dev/uinput
```

Si el dispositivo existe pero tu usuario no puede escribirlo, tenes que habilitar permisos persistentes con una regla de `udev` o ajustar el grupo propietario del dispositivo.

## Como esta armado el backend real

El modo `mupen64plus` hace esto por sala:

1. crea un `configdir` temporal para `mupen64plus`
2. crea un `null sink` de PulseAudio dedicado a la sala
3. levanta `Xvfb`
4. ejecuta `mupen64plus` en modo windowed sobre ese display virtual
5. captura video con `ffmpeg` desde `x11grab`
6. captura audio con `ffmpeg` desde `${sink}.monitor`
7. transmite video y audio a los clientes por endpoints HTTP de streaming

## Seleccion de renderer

El servidor elige automaticamente el primer renderer disponible en este orden:

1. `mupen64plus-video-z64` + `mupen64plus-rsp-z64`
2. `mupen64plus-video-glide64mk2`
3. `mupen64plus-video-glide64`
4. `mupen64plus-video-arachnoid`
5. `mupen64plus-video-rice`

La preferencia actual es `z64` porque `rice` puede entregar audio valido pero frames negros en un display virtual/headless.

## Inputs del backend real

El servidor no depende del teclado del navegador para que `Mupen64Plus` lea inputs locales. En cambio:

- cada cliente envia su `input-state` por WebSocket
- el servidor aplica un delay artificial
- despues inyecta cambios de tecla hacia la ventana del emulador usando `xdotool`

Actualmente:

- jugador 1 usa el mapping de teclado por defecto del plugin SDL
- jugador 2 usa un mapping alternativo definido en el `mupen64plus.cfg` temporal

## Uso

```bash
npm run dev
```

Abrir dos navegadores, elegir `Mupen64Plus adapter`, crear una sala, subir una ROM valida desde el host y marcar `ready` en ambos lados.

Para un probe automatizado sin navegador:

```bash
node scripts/probe-mupen-session.mjs "/ruta/a/tu.rom.z64"
```

## Verificacion hecha

- sintaxis de `server.mjs`, `public/js/app.js` y `public/js/netplay.js`
- respuesta HTTP `200` del frontend autoritativo
- backend `mupen64plus` expuesto al cliente como disponible
- smoke test con dos clientes WebSocket en backend demo
- smoke test del pipeline real con ROM invalida:
  - sala creada
  - ROM subida
  - `session-start`
  - intento real de arranque de `Mupen64Plus`
  - aborto controlado con mensaje de error del emulador
- probe real con ROM valida usando `scripts/probe-mupen-session.mjs`:
  - `session-live` confirmada
  - audio MP3 real confirmado
  - con `rice`, el primer JPEG sale negro en este entorno headless

## Limite actual

Con `mupen64plus-video-rice` el backend ya llega a `session-live`, entrega audio real y expone `video.mjpeg`, pero los JPEG salen negros en este entorno headless. El siguiente paso operativo es instalar `mupen64plus-video-z64` + `mupen64plus-rsp-z64`, reiniciar y volver a probar.
