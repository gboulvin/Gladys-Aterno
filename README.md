# Aterno for Gladys Assistant

External integration for [Gladys Assistant](https://gladysassistant.com) that
controls **Aterno radiators** through the **Eco Aterno box**, over the local
network or through the cloud.

> Community project, not affiliated with nor endorsed by Aterno. First
> version, developed against a simulated box: see [Status](#status).

## Features

- One Gladys device per radiator paired with the box: target temperature,
  room temperature, heating on/off, frost protection, boost (bathroom
  models), open-window detection, presence detection.
- **Local and cloud**: local network first, cloud relay otherwise, automatic
  fallback with a "degraded" badge, automatic return to the preferred
  channel.
- **Finds the box by itself**: no IP address to enter — Gladys looks for the
  box on the network (mDNS), the integration checks it is the right one with
  the MAC address and the password, and finds it again when its address
  changes.
- **Older MyAterno box** too (the box of the My Aterno app), on the local
  network: its own binary protocol on port 54321, zones and rooms read from
  the box, target temperature, room temperature, on/off and frost protection.
- **Live updates**: the box pushes every change (app, thermostat) as it
  happens; a periodic full read is the safety net.
- **Scene triggers**: radiator mode changed, radiator fault, box connection
  changed.
- **Scene actions**: set the target temperature, change the heating mode,
  start/stop the boost, refresh — for one radiator or all of them.
- **Dashboard widgets**: an overview of the installation and a per-radiator
  card with quick actions.
- **Four languages**: English, French, German, Spanish — manifest, messages
  and documentation.

User documentation: [English](docs/en.md) · [Français](docs/fr.md) ·
[Deutsch](docs/de.md) · [Español](docs/es.md).

## Requirements

- Gladys Assistant 5.1.0 or later.
- An Eco Aterno box with its radiators paired in the Eco Aterno app, its MAC
  address (back of the box) and its password (chosen in the app).

## How it works

The Eco Aterno box is a Delta Dore Tydom gateway under the Aterno brand, and
the Eco Aterno app embeds the Tydom client library. The integration speaks
the same protocol as the app:

- a WebSocket to the box (`wss://<box>/mediation/client?mac=<MAC>&appli=1`)
  or to the cloud relay (`mediation.tydom.com`), authenticated with HTTP
  Digest (user = MAC address, password = the one of the box);
- HTTP/1.1 messages inside the WebSocket frames, in both directions:
  `GET /configs/file`, `GET /devices/meta`, `GET /devices/data`,
  `PUT /devices/<id>/endpoints/<id>/data`, and `PUT /devices/data` pushed by
  the box on every change.

The older **MyAterno** box speaks another protocol: binary X3D frames in a
TLS socket on port 54321, authenticated with the password of the box, plus
its site description `http://<box>/f/TYDOM.dat`. Nothing about it was
published; the integration implements it from what the My Aterno Android app
does (studied for interoperability, no code copied), validated on a real box.

The protocol is not documented by the manufacturer. It is known from the
open-source projects that implement it for Delta Dore hardware —
[tydom2mqtt](https://github.com/fmartinou/tydom2mqtt),
[hass-deltadore-tydom-component](https://github.com/CyrilP/hass-deltadore-tydom-component),
[node-tydom-client](https://github.com/mgcrea/node-tydom-client) — which this
integration follows for the handshake, the framing and the heating commands.

```
index.js                          starts the SDK and the integration
src/app.js                        SDK handlers <-> bridge events (takes the Gladys client)
src/bridge.js                     the connection to the box: channel choice, fallback, retries, commands
src/radiators.js                  radiator model: box values -> state, intent -> writes (pure)
src/devices.js                    radiators as Gladys devices: discovery, states, commands
src/scenes.js                     scene triggers and scene actions
src/widgets.js                    dashboard widgets
src/i18n.js                       runtime texts in en / fr / de / es
src/config.js                     defaults + normalization of the configuration
src/discovery.js                  finds the box on the local network (mDNS, through Gladys)
src/myaterno/client.js            client of the older MyAterno box, same interface as the Tydom client
src/myaterno/protocol.js          MyAterno binary frames (X3D registers, port 54321)
src/myaterno/site.js              TYDOM.dat of the MyAterno box: heating zones and rooms
src/tydom/client.js               WebSocket client of the box (local + cloud)
src/tydom/protocol.js             HTTP-over-WebSocket framing
src/tydom/digest.js               HTTP Digest authentication
gladys-assistant-integration.json manifest: config, actions, triggers, scene actions, widgets
docs/<lang>.md                    user documentation, re-hosted by Gladys
test/                             node --test: fake Gladys (SDK) + simulated box
```

## Status

Version 0.x. The integration is covered by tests end to end — the real
WebSocket client against a local server speaking the protocol, the whole
integration against the fake Gladys of the SDK and a simulated box.

**Reported working on real hardware:**

- Eco Aterno box (version 0.1.0, one user): the connection **through the
  cloud**, the discovery of its two radiators, and a command sent from the
  dashboard widget ("all frost protection").
- MyAterno box (`ATERNOv01.09.01`, one user, with standalone test scripts
  built from the same protocol code, before it was added to the
  integration): the local authentication, the discovery of its 4 heating
  zones and their rooms, the reading of setpoints, modes and room
  temperatures, and the writing of a setpoint and of the absence mode. The
  integration itself has not yet run on that box.

Still open, because nobody reported on it yet:

- the **local connection** (legacy TLS, self-signed certificate: handled the
  way the reference projects do);
- the **automatic search of the box** on the network: the service type and
  name it announces come from what the Eco Aterno app looks for (mDNS,
  `_http._tcp` / `_https._tcp`, `TYDOM-…`), not from a box seen answering;
- the exact set of values an Aterno receiver reports (the integration only
  exposes what the box declares, and only writes what it declares writable);
- on the MyAterno box: the integration as a whole (the protocol was
  validated with test scripts), zones other than "setpoint in degrees"
  (fil-pilote orders, on/off) which are left out, and the remote access of
  that box, which is not supported.

If you run it on real hardware, please open an issue with the integration
logs at `LOG_LEVEL=debug` (they never contain the password) — working or not.

## Development

```bash
npm install
npm test               # node --test
npm run lint           # ESLint
npm run format:check   # Prettier, as the CI runs it
npm run format         # Prettier, fix in place
```

Run it against a Gladys instance:

```bash
GLADYS_HOST_API_URL="http://localhost:1443" \
GLADYS_INTEGRATION_TOKEN="<token>" \
GLADYS_INTEGRATION_SELECTOR="aterno" \
LOG_LEVEL=debug \
npm start
```

Check the store admission rules before a release:

```bash
npx github:GladysAssistant/integration-store .
```

## Releasing

Describe the changes under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md),
then run **Actions → Release → Run workflow** (`patch`, `minor` or `major`).
The workflow bumps the version in `package.json` and in the manifest
(`version` and `docker_image`), rolls the changelog, tags, builds the
`linux/amd64` + `linux/arm64` image to `ghcr.io/gboulvin/gladys-aterno` and
publishes the GitHub Release. Never edit the versions by hand.

For Gladys to list the integration in its store, the repository must be
public and carry the GitHub topic `gladys-assistant-integration`.

See [CLAUDE.md](CLAUDE.md) for the project rules and
[SECURITY.md](SECURITY.md) to report a vulnerability.

## License

Apache-2.0. Started from the official
[JavaScript integration template](https://github.com/GladysAssistant/integration-template-js).

Aterno and Eco Aterno are trademarks of their owner; Delta Dore and Tydom are
trademarks of Delta Dore. They are named here to describe compatibility only.
