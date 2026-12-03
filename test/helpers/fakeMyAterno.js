// -----------------------------------------------------------------------------
// A simulated MyAterno box (Tydom 1.0, early firmware), for the tests: the
// binary X3D protocol on a plain TCP socket of the loopback interface (the
// client runs with `secure: false`), and TYDOM.dat on an HTTP server.
//
// It answers the way the real box did in the captures (no separate
// acknowledgement, status 6), applies the writes, and records every frame it
// received.
// -----------------------------------------------------------------------------

import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { withChecksum } from '../../src/myaterno/protocol.js';

export const PASSWORD = 'box-password';
export const IDENTITY = 'ATERNOv01.09.01';

export const SITE_XML =
  '<?xml version="1.0" encoding="utf-8" standalone="no"?><site version="1.0"><devices>' +
  '<device id="ip gateway" type="IP Gateway" name="ip gateway"><dataset>' +
  '<data id="mac address" protocol="x3d" value="001A25000000" /></dataset></device>' +
  '<device id="mesh.4.1" type="X3D HVAC" name="Product 2"><dataset>' +
  '<data id="setpoint.temperature" protocol="x3d" value="160" /></dataset></device>' +
  '<device id="mesh.4.3" type="X3D HVAC" name="Product 1"><dataset /></device>' +
  '<device id="mesh.4.0" type="X3D HVAC" name="Product 1"><dataset /></device>' +
  '<device id="mesh.4.2" type="X3D HVAC" name="Product 1"><dataset /></device>' +
  '</devices><groups>' +
  '<group id="room.a" type="room" name="salon"><devicectxs>' +
  '<devicectx ref="mesh.4.1" /><devicectx ref="mesh.4.0" /></devicectxs></group>' +
  '<group id="room.b" type="room" name="mezzanine"><devicectxs>' +
  '<devicectx ref="mesh.4.2" /></devicectxs></group>' +
  '<group id="room.c" type="room" name="chambre parents"><devicectxs>' +
  '<devicectx ref="mesh.4.3" /></devicectxs></group>' +
  '</groups></site>';

const frame = (bytes) => {
  const body = Uint8Array.from(bytes);
  body[0] = body.length + 2;
  return withChecksum(body);
};

export function defaultZones() {
  // network 4, zones 0-3: [setpoint byte, mode byte, temperature (hundredths), type byte]
  return {
    0: { setpoint: 38, mode: 0x10, temperature: 1877, type: 0xe1 },
    1: { setpoint: 38, mode: 0x10, temperature: 1877, type: 0xe1 },
    2: { setpoint: 36, mode: 0x00, temperature: 1911, type: 0xe1 },
    3: { setpoint: 35, mode: 0x00, temperature: 1745, type: 0xe1 },
  };
}

export async function startFakeMyAterno({ zones = defaultZones(), site = SITE_XML } = {}) {
  const box = {
    zones,
    site,
    received: [],
    sockets: new Set(),
    silent: false, // answer nothing (a box that hangs)
    ackFirst: false, // send a bare acknowledgement before each answer
  };

  function answerRegister(request) {
    const network = request[4];
    const mask = request[21] | (request[22] << 8);
    const group = request[24];
    const sub = request[25] & 0xf0;
    const write = (request[23] & 8) === 8;
    if (network !== 4) {
      return frame([
        0,
        6,
        1,
        1,
        network,
        0,
        10,
        0,
        8,
        0,
        0,
        0,
        network + 0x80,
        5,
        0x98,
        0,
        0,
        0,
        0,
        0,
        0,
        request[21],
        request[22],
        0x21,
        group,
        sub | 1,
        0,
        0,
      ]);
    }
    const present = Object.keys(box.zones).reduce((bits, z) => bits | (1 << Number(z)), 0);
    const values = [];
    for (let zone = 0; zone < 16; zone += 1) {
      if (!((mask >> zone) & 1) || !box.zones[zone]) {
        if (zone < 4) values.push(0, 0);
        continue;
      }
      const state = box.zones[zone];
      if (write) {
        const low = request[28 + 2 * zone];
        const high = request[29 + 2 * zone];
        if (group === 22 && sub === 0x30) {
          if (low !== 255) {
            state.setpoint = low;
            state.mode = high & 7;
          } else if ((high & 7) !== 7) {
            state.mode = high & 7;
            if (state.mode === 2) {
              state.mode |= 0x20; // the box flags frost protection in absence
            }
          }
        }
        values.push(low, high);
      } else if (group === 22 && sub === 0x10) {
        values.push(state.mode === 0x22 ? 14 : state.setpoint, state.mode);
      } else if (group === 22 && sub === 0x00) {
        values.push(1, state.type);
      } else if (group === 21 && sub === 0x10) {
        values.push(state.temperature & 0xff, (state.temperature >> 8) & 0xff);
      } else {
        values.push(0, 0);
      }
    }
    return frame([
      0,
      6,
      1,
      1,
      network,
      0,
      10,
      0,
      8,
      0,
      0,
      0,
      network + 0x80,
      5,
      0x98,
      0,
      0,
      present & 0xff,
      present >> 8,
      present & 0xff,
      present >> 8,
      mask & 0xff,
      mask >> 8,
      write ? 0x29 : 0x21,
      group,
      sub | 1,
      present & 0xff,
      present >> 8,
      ...values,
    ]);
  }

  function answer(request) {
    if (request[2] === 0x82 && request[3] === 0x02) {
      const pwd = request.subarray(10, 10 + request[9] - 1).toString('utf8');
      if (pwd !== PASSWORD) {
        return frame([0, 0x0f, 0x82, 0x02, 0, 0, 0, 0]);
      }
      return frame([
        0,
        6,
        0x82,
        0x02,
        0,
        0,
        0,
        0,
        IDENTITY.length + 2,
        0,
        ...Buffer.from(IDENTITY),
      ]);
    }
    if (request[2] === 0x82 && request[3] === 0) {
      return frame([0, 6]);
    }
    if (request[2] === 0x80 && request[3] === 0x0a) {
      const entries = Array(12).fill(0);
      entries[4] = Object.keys(box.zones).reduce((bits, z) => bits | (1 << Number(z)), 0);
      return frame([
        0,
        6,
        0x80,
        0x0a,
        0,
        0,
        0,
        0,
        1 + 2 * entries.length,
        ...entries.flatMap((m) => [m & 0xff, m >> 8]),
      ]);
    }
    if (request[2] === 1 && request[3] === 1) {
      return answerRegister(request);
    }
    return null;
  }

  const server = net.createServer((socket) => {
    box.sockets.add(socket);
    socket.on('close', () => box.sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    socket.on('data', (data) => {
      buffer = Buffer.concat([buffer, data]);
      while (buffer.length > 0 && buffer.length >= buffer[0]) {
        const request = buffer.subarray(0, buffer[0]);
        buffer = buffer.subarray(buffer[0]);
        box.received.push(Buffer.from(request));
        if (box.silent) {
          continue;
        }
        const reply = answer(request);
        if (box.ackFirst && request[0] > 10) {
          socket.write(frame([0, 6]));
        }
        if (reply) {
          socket.write(reply);
        }
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const web = http.createServer((request, response) => {
    if (request.url === '/f/TYDOM.dat' && box.site !== null) {
      response.writeHead(200, { 'Content-Type': 'text/xml' });
      response.end(box.site);
    } else {
      response.writeHead(404);
      response.end();
    }
  });
  web.listen(0, '127.0.0.1');
  await once(web, 'listening');

  box.port = server.address().port;
  box.sitePort = web.address().port;
  box.writes = () =>
    box.received
      .filter((f) => f[2] === 1 && f[3] === 1 && f[23] & 8)
      .map((f) => ({
        zone: Math.log2(f[21] | (f[22] << 8)),
        register: [f[24], f[25] & 0xf0],
        value: [f[f.length - 4], f[f.length - 3]],
      }));
  box.disconnect = () => {
    for (const socket of box.sockets) {
      socket.destroy();
    }
  };
  box.stop = async () => {
    box.disconnect();
    server.close();
    web.close();
  };
  return box;
}
