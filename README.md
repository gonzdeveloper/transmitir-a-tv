# Pantalla TV

Comparte la pantalla de tu PC a un televisor conectado a la misma red WiFi. La tele
solo necesita abrir una URL local en su navegador: no hay que instalar nada en el TV.

```
PC (ffmpeg captura + Node sirve)  ──WiFi──►  TV (navegador abre http://IP:8099/)
```

## Instalación

```powershell
git clone https://github.com/gonzdeveloper/transmitir-a-tv.git
cd transmitir-a-tv
.\scripts\iniciar.cmd
```

No hay dependencias de npm: alcanza con Node.js y ffmpeg (ver Requisitos).

## Cómo funciona

1. `ffmpeg` captura el escritorio de Windows (`gdigrab`) a la resolución y FPS elegidos.
2. Lo codifica en H.264 con `libx264` en modo baja latencia.
3. Lo publica de dos maneras posibles:
   - **MSE** (modo baja latencia): fragmentos MP4 de 0,25 s por HTTP, el navegador los
     alimenta con `MediaSource`. Es el modo recomendado para ver con poco retraso. Si
     un equipo no tiene MSE (iPhone, algunos TV), el servidor levanta un HLS auxiliar
     automáticamente para ese cliente.
   - **HLS**: segmentos de 0,5 s o 1 s. Más compatible con navegadores de TV viejos.
4. `server.js` sirve el reproductor, el stream y la API en el puerto `8099`
   (HTTP y HTTPS a la vez, con certificado autofirmado; si el puerto está ocupado
   prueba el siguiente y lo muestra en el panel).
5. La tele reproduce con `MediaSource`, HLS nativo (Tizen, webOS, Safari) o con
   **hls.js**, incluido en `public/`. No necesita internet.

Latencia típica: **0,4 a 0,7 segundos** en modo MSE, **1 a 2,5 segundos** con HLS baja
latencia y **2 a 4 segundos** con HLS normal. Alcanza para mostrar una presentación o
un video. Para jugar mirando la tele hace falta una app nativa de streaming (ver
"Jugar en la TV").

## Requisitos

- Windows 10/11.
- Node.js 18 o superior (`node --version`).
- ffmpeg en el `PATH`, o en `bin/ffmpeg.exe`, o apuntado con la variable `FFMPEG_PATH`.
  Instalación rápida: `winget install Gyan.FFmpeg` (después reabrir la terminal).
- PC y tele en la misma red WiFi/LAN.
- Un navegador en el TV que soporte HLS o MediaSource (cualquier smart TV de 2018 en
  adelante; comprobalo con la página `/diagnostico`).

## Inicio rápido

1. Doble clic en `scripts/iniciar.cmd` (o `node server.js` en una terminal).
2. Se abre el panel en `http://localhost:8099/panel`.
3. En la tele: abrir el navegador y escribir la URL que muestra el panel, por ejemplo
   `http://192.168.1.100:8099/`.
4. En el panel: **Iniciar transmisión**.

La pantalla del TV se conecta sola cuando arranca el envío y queda esperando cuando
se detiene.

## Firewall

La primera vez Windows puede preguntar si permitir Node.js en la red. Aceptar para
redes privadas. Si no aparece el aviso y la tele no carga la URL, abrir PowerShell
como administrador y ejecutar:

```powershell
.\scripts\firewall.ps1
```

El script crea la regla de entrada para el puerto indicado (8099 por defecto) en los
perfiles `Private` y `Domain`. Si tu red está marcada como "Pública" la regla no se
aplica: cambiala a "Privada" en Configuración > Red e internet.

Si el servidor arrancó en otro puerto porque el 8099 estaba ocupado, pasale ese puerto
al script: `.\scripts\firewall.ps1 -Port 8100`.

## Si el TV exige https

Algunos navegadores de TV convierten la dirección escrita a mano en `https://...` y
muestran "error de protocolo SSL". El servidor acepta los dos protocolos en el mismo
puerto, con un certificado autofirmado generado para esta PC
(`certs/pantalla-tv.pfx`, creado con `New-SelfSignedCertificate` y válido 5 años).

En la tele, probá en este orden:

1. `http://192.168.1.100:8099/` con `http://` escrito a mano.
2. Si el navegador insiste con https: `https://192.168.1.100:8099/`, aceptá la
   advertencia de certificado ("Continuar", "Avanzado", "Entrar de todos modos").

El certificado no lo firma una autoridad pública (ninguna CA emite certificados para
IPs privadas), así que la advertencia es esperable. Si el navegador del TV no permite
continuar, ese TV no puede usar el visor web: probá con otra app o con otro navegador
del TV.

### Generar el certificado

El repositorio no incluye certificados. En una copia nueva, o si cambia la IP de la PC:

```powershell
.\scripts\certificado.ps1
```

Crea `certs/pantalla-tv.pfx` con las IPs locales y `certs/passphrase.txt`. Después
reiniciá el servidor. Sin certificado el servidor arranca solo con HTTP y lo avisa en
la consola.

## Ajustes

Desde el panel:

| Ajuste | Para qué |
| --- | --- |
| Resolución | 720p consume menos WiFi; 1080p se ve más nítido. |
| FPS | 30 es el equilibrio; 60 para movimiento, 15 para ahorrar ancho de banda. |
| Bitrate | 3 Mbps para WiFi flojo; 8-12 Mbps si la tele está cerca del router. |
| Modo de envío | MSE para baja latencia; HLS si el navegador del TV no soporta MediaSource. |
| Latencia | Baja usa segmentos de 0,5 s (recomendado). Normal usa 1 s, más estable en WiFi flojo. |
| Audio | Opcional. Requiere un dispositivo de loopback (ver abajo). |
| Detener sin espectadores | Apaga la captura si nadie está mirando (0 = nunca). |
| Mostrar cursor | Incluir o no el puntero del mouse en la captura. |

Los cambios se aplican al pulsar **Aplicar ajustes** con la transmisión activa.

## Audio del sistema

Windows no expone el audio de salida como entrada por defecto: hace falta un
dispositivo de **loopback**. Un micrófono captura el sonido ambiente, no lo que
reproduce la PC.

Opciones, de más simple a más completa:

1. **Mezcla estéreo (Stereo Mix)** si el driver de audio la ofrece: Configuración >
   Sistema > Sonido > Más configuración de sonido > pestaña Grabar, clic derecho en un
   espacio vacío, "Mostrar dispositivos deshabilitados", habilitar *Mezcla estéreo*.
   Después, en el panel: botón **Actualizar dispositivos** y elegirla.
2. **VB-Cable** (https://vb-audio.com/Cable/), cuando el driver no expone Stereo Mix.
   Instalar como administrador (no hace falta reiniciar). En Sonido, poner
   *CABLE Input* como salida predeterminada y elegir *CABLE Output* en el panel. Para
   seguir escuchando en los parlantes: Grabar > CABLE Output > Propiedades > Escuchar >
   "Escuchar este dispositivo" apuntando a los parlantes.
3. **VoiceMeeter Banana** si además querés mezclar micrófono y audio del sistema.

El audio funciona en los dos modos (MSE y HLS). Para audio de juego con baja latencia
la app nativa (Moonlight, Steam Link) sigue siendo la vía correcta.

## Jugar en la TV

El navegador del TV no alcanza para jugar mirando la tele. Aun en modo MSE quedan
0,4 a 0,7 segundos de retraso: sirve para mirar, no para apuntar o reaccionar.

Para jugar con la tele como pantalla:

- **Moonlight + Sunshine** (Android TV / Google TV): 30-60 ms, decodificación por
  hardware y soporte de joystick. Sunshine en la PC, Moonlight en el TV.
- **Steam Link** (app para Samsung o Android TV, o caja Steam Link): misma idea.
- **HDMI** de 5-10 m, o adaptador inalámbrico de 60 GHz: lo más simple, sin compresión.

Este proyecto sigue sirviendo para mostrar el escritorio, videos o diapositivas.

## Estructura

```
pantalla-tv/
├── server.js               servidor HTTP/HTTPS + control de ffmpeg (sin dependencias)
├── public/
│   ├── viewer.html         página que abre la tele (MSE y HLS)
│   ├── panel.html          panel de control en la PC
│   ├── diag.html           diagnóstico del navegador del TV
│   └── hls.min.js          reproductor HLS incluido (hls.js 1.7.4)
├── scripts/
│   ├── iniciar.cmd         lanzador para Windows
│   ├── firewall.ps1        abre el puerto en el firewall (requiere administrador)
│   └── certificado.ps1     genera el certificado HTTPS local
├── certs/                  certificado autofirmado (no se versiona)
├── stream/                 segmentos HLS temporales (se limpian al iniciar/detener)
└── README.md
```

## API

| Método | Ruta | Uso |
| --- | --- | --- |
| GET | `/api/status` | Estado, configuración, URLs e indicador de tiempo real. |
| GET | `/api/log` | Últimas líneas del registro de ffmpeg. |
| GET | `/api/devices` | Dispositivos de audio DirectShow disponibles. |
| POST | `/api/start` | `{fps, height, bitrateKbps, audioDevice, lowLatency, transport, autoStopMinutes, drawMouse}` |
| POST | `/api/stop` | Detiene la captura. |

Ejemplo:

```powershell
Invoke-RestMethod -Method Post -Uri http://localhost:8099/api/start `
  -ContentType 'application/json' `
  -Body '{"fps":30,"height":1080,"bitrateKbps":8000}'
```

## Problemas frecuentes

**La tele no abre la URL.**
Probá la misma URL desde el celular conectado al mismo WiFi. Si el celular tampoco
entra: firewall o IP equivocada. Si el celular entra y la tele no: el TV está en otra
red (invitados), tiene el navegador bloqueado o el router usa aislamiento de clientes.

**El panel dice "Transmitiendo" pero se ve negro.**
Abrí `http://IP:8099/diagnostico` en el navegador del TV y mirá "Puede ver el stream".
Si dice "no", el navegador del TV es demasiado viejo para HLS/MSE.

**En modo MSE la tele queda en negro o con error.**
Ese navegador no soporta MediaSource con H.264. En el panel cambiá **Modo de envío** a
HLS y volvé a aplicar.

**Error de protocolo SSL en la tele.**
El navegador está intentando https contra el puerto HTTP. Escribí la dirección con
`http://` completo; si insiste, usá `https://IP:8099/` y aceptá el certificado
autofirmado (ver "Si el TV exige https").

**La imagen se corta o se congela.**
WiFi inestable. Bajá bitrate a 3 Mbps y resolución a 720p. Si la tele está lejos del
router, probá acercarla o usar un repetidor.

**La captura se ve recortada o el mouse desalineado.**
Pasa cuando Windows usa escalado de pantalla (125 %, 150 %). Poné la escala en 100 %
en Configuración > Pantalla, o reiniciá la captura después de cambiarla.

**El puerto está ocupado.**
El servidor prueba automáticamente el puerto siguiente (8099, 8100, …) y muestra la
URL real en el panel y en la consola. Para forzar otro: `$env:PORT=8200; node server.js`.

**ffmpeg no aparece.**
`ffmpeg -version` en la terminal. Si no está, `winget install Gyan.FFmpeg`. También
podés descargarlo y dejarlo en `bin/ffmpeg.exe`.

## Límites

- Captura el escritorio completo (con varios monitores, todos juntos).
- Sin autenticación: cualquiera en la red local puede abrir el visor. No lo expongas
  a internet ni lo dejes corriendo en redes públicas.
- La latencia mínima del navegador es de 0,4-0,7 s (MSE). Para jugar hace falta una
  app nativa; ver "Jugar en la TV".
- Un TV con navegador anterior a 2017 puede no soportar el stream.

