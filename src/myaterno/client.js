// -----------------------------------------------------------------------------
// Connection to the older MyAterno box (Tydom 1.0, early firmware), on the
// local network only: TLS on port 54321, binary X3D frames (protocol.js).
//
// It exposes the same small interface as the Eco Aterno client
// (src/tydom/client.js): connect(), get/put/post(url), `connected`, close(),
// and a 'close' event. The few requests the bridge sends are answered by
// translating them into X3D exchanges, so the bridge, the radiator model,
// the devices, the scenes and the widgets work unchanged:
//
//   GET /configs/file, /groups/file -> TYDOM.dat (zones, rooms) + live discovery
//   GET /devices/meta               -> what a zone can do
//   GET /devices/data               -> setpoint, mode and room temperature
//   PUT /devices/<net>/endpoints/<zone>/data -> setpoint / mode writes
//
// A zone is device `<network>`, endpoint `<zone>` (its `mesh.<n>.<z>` name in
// the box): stable for as long as the zone stays paired.
//
// The box does not push changes: the bridge's periodic refresh picks up what
// was changed on a thermostat.
// -----------------------------------------------------------------------------

import { EventEmitter } from 'node:events';
import net from 'node:net';
import tls from 'node:tls';
import { LOCAL_TLS_OPTIONS, TRANSPORT, TydomAuthError } from '../tydom/client.js';
import {
  KEEP_SETPOINT,
  MODE,
  REGISTER,
  decodeTemperature,
  isAck,
  isRefused,
  isSetpointZone,
  keepAliveFrame,
  loginFrame,
  networksFrame,
  parseLogin,
  parseNetworks,
  parseRegister,
  registerFrame,
  setpointFromByte,
  setpointToByte,
} from './protocol.js';
import { fetchSite, parseSite } from './site.js';

export const MYATERNO_PORT = 54321;

const DEFAULTS = {
  port: MYATERNO_PORT,
  sitePort: 80,
  secure: true,
  connectTimeout: 10_000,
  requestTimeout: 8_000,
  keepAliveInterval: 30_000,
};

// The box resets a half-received frame after a pause, so does the reader.
const FRAME_GAP_MS = 500;

const MODE_TO_HVAC = { [MODE.NORMAL]: 'NORMAL', [MODE.STOP]: 'STOP', [MODE.ABSENCE]: 'ANTI_FROST' };
const HVAC_TO_MODE = { NORMAL: MODE.NORMAL, STOP: MODE.STOP, ANTI_FROST: MODE.ABSENCE };

const ZONE_META = [
  { name: 'setpoint', type: 'numeric', permission: 'rw', min: 5, max: 30, step: 0.5 },
  { name: 'hvacMode', type: 'string', permission: 'rw', enum_values: Object.keys(HVAC_TO_MODE) },
  { name: 'temperature', type: 'numeric', permission: 'r' },
  { name: 'tempSensorDefect', type: 'boolean', permission: 'r' },
];

const sameRegister = (a, b) => a[0] === b[0] && a[1] === b[1];

export class MyAternoClient extends EventEmitter {
  /**
   * @param {object} options
   * @param {string} options.host IP address of the box on the local network
   * @param {string} options.password password of the box
   * @param {number} [options.port] 54321
   * @param {number} [options.sitePort] 80, for TYDOM.dat
   * @param {boolean} [options.secure] false = plain TCP, for the tests only
   * @param {object} [options.logger]
   */
  constructor(options) {
    super();
    this.options = { ...DEFAULTS, ...options };
    this.transport = TRANSPORT.LOCAL;
    this.logger = this.options.logger;
    this.socket = null;
    this.ready = false;
    this.closed = false;
    this.buffer = Buffer.alloc(0);
    this.lastByteAt = 0;
    this.waiter = null;
    this.queue = Promise.resolve();
    this.identity = null;
    this.zones = null; // [{ network, zone, name, room }]
    this.keepAliveTimer = null;
  }

  get connected() {
    return this.ready && !this.closed;
  }

  // --- Connection ------------------------------------------------------------

  async connect() {
    await this.open();
    let answer;
    try {
      answer = await this.exchange(loginFrame(this.options.password), parseLogin, 'authentication');
    } catch (err) {
      this.close();
      throw err.refused ? new TydomAuthError() : err;
    }
    this.identity = answer || 'MyAterno';
    this.ready = true;
    this.startKeepAlive();
  }

  open() {
    const { host, port, secure, connectTimeout } = this.options;
    return new Promise((resolve, reject) => {
      const onConnected = () => {
        socket.setTimeout(0);
        resolve();
      };
      const socket = secure
        ? tls.connect({ host, port, ...LOCAL_TLS_OPTIONS }, onConnected)
        : net.connect({ host, port }, onConnected);
      this.socket = socket;
      socket.setTimeout(connectTimeout, () =>
        socket.destroy(new Error(`No answer from ${host}:${port}`)),
      );
      socket.on('data', (data) => this.handleData(data));
      socket.on('error', (err) => {
        reject(err);
        this.logger?.debug(`MyAterno socket error: ${err.message}`);
      });
      socket.on('close', () => {
        reject(new Error('The connection closed before it opened'));
        this.handleClose();
      });
    });
  }

  handleData(data) {
    const now = Date.now();
    if (now - this.lastByteAt > FRAME_GAP_MS) {
      this.buffer = Buffer.alloc(0);
    }
    this.lastByteAt = now;
    this.buffer = Buffer.concat([this.buffer, data]);
    while (this.buffer.length > 0) {
      const size = this.buffer[0];
      if (size < 3) {
        // Not the start of a frame: drop the byte and resynchronize.
        this.buffer = this.buffer.subarray(1);
        continue;
      }
      if (this.buffer.length < size) {
        break;
      }
      const frame = this.buffer.subarray(0, size);
      this.buffer = this.buffer.subarray(size);
      this.handleFrame(frame);
    }
  }

  handleFrame(frame) {
    const waiter = this.waiter;
    if (!waiter) {
      this.logger?.debug(`MyAterno: unexpected frame ${frame.toString('hex')}`);
      return;
    }
    if (isRefused(frame)) {
      this.waiter = null;
      clearTimeout(waiter.timer);
      const err = new Error(`${waiter.label} refused by the box (status ${frame[1]})`);
      err.refused = true;
      waiter.reject(err);
      return;
    }
    const result = waiter.match(frame);
    if (result === undefined || result === null) {
      return; // a bare acknowledgement, or a frame for something else
    }
    this.waiter = null;
    clearTimeout(waiter.timer);
    waiter.resolve(result);
  }

  handleClose() {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.ready = false;
    clearInterval(this.keepAliveTimer);
    if (this.waiter) {
      clearTimeout(this.waiter.timer);
      this.waiter.reject(new Error(`${this.waiter.label} failed: connection closed`));
      this.waiter = null;
    }
    this.emit('close');
  }

  close() {
    clearInterval(this.keepAliveTimer);
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy();
    } else {
      this.handleClose();
    }
  }

  // One exchange at a time: the box answers in order, and the radio behind it
  // is slow. `match(frame)` returns the answer, or undefined for "not mine".
  exchange(frame, match, label) {
    const run = () =>
      new Promise((resolve, reject) => {
        if (this.closed || !this.socket) {
          reject(new Error(`${label} failed: not connected to the box`));
          return;
        }
        const timer = setTimeout(() => {
          this.waiter = null;
          reject(new Error(`${label} failed: no answer from the box`));
        }, this.options.requestTimeout);
        this.waiter = { match, resolve, reject, timer, label };
        this.socket.write(frame);
      });
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }

  readRegister(network, zones, register) {
    return this.exchange(
      registerFrame(network, zones, register),
      (frame) => {
        const answer = parseRegister(frame);
        return answer &&
          !answer.write &&
          answer.network === network &&
          sameRegister(answer.register, register)
          ? answer.values
          : undefined;
      },
      `read ${register.join('/')} of network ${network}`,
    );
  }

  writeRegister(network, zone, register, value) {
    return this.exchange(
      registerFrame(network, [zone], register, { [zone]: value }),
      (frame) => {
        const answer = parseRegister(frame);
        return answer &&
          answer.write &&
          answer.network === network &&
          sameRegister(answer.register, register)
          ? true
          : undefined;
      },
      `write ${register.join('/')} of zone ${network}.${zone}`,
    );
  }

  startKeepAlive() {
    const { keepAliveInterval } = this.options;
    if (!keepAliveInterval) {
      return;
    }
    this.keepAliveTimer = setInterval(() => {
      this.ping().catch((err) => {
        this.logger?.warn(`Keep-alive failed, closing the connection: ${err.message}`);
        this.close();
      });
    }, keepAliveInterval);
    this.keepAliveTimer.unref?.();
  }

  ping() {
    return this.exchange(
      keepAliveFrame(),
      (frame) => (isAck(frame) ? true : undefined),
      'keep-alive',
    );
  }

  // --- Zones -----------------------------------------------------------------

  // The heating zones: the live list of the box, named after TYDOM.dat.
  async loadZones() {
    let site = [];
    try {
      site = parseSite(await fetchSite(this.options.host, { port: this.options.sitePort })).zones;
    } catch (err) {
      this.logger?.warn(`TYDOM.dat could not be read, zones will be unnamed: ${err.message}`);
    }
    let networks = null;
    try {
      networks = await this.exchange(networksFrame(), parseNetworks, 'network list');
    } catch (err) {
      this.logger?.warn(`The network list could not be read: ${err.message}`);
    }

    const candidates = new Map();
    for (const zone of site) {
      candidates.set(`${zone.network}.${zone.zone}`, { ...zone });
    }
    for (const [network, zones] of Object.entries(networks ?? {})) {
      for (const zone of zones) {
        const key = `${network}.${zone}`;
        if (!candidates.has(key)) {
          candidates.set(key, { network: Number(network), zone, name: '', room: null, live: true });
        } else {
          candidates.get(key).live = true;
        }
      }
    }

    // Keep the heating zones. A zone whose type cannot be read stays if the
    // app declared it as heating (TYDOM.dat); a zone found only live must
    // prove it is a heating zone.
    const byNetwork = new Map();
    for (const zone of candidates.values()) {
      byNetwork.set(zone.network, [...(byNetwork.get(zone.network) ?? []), zone]);
    }
    const kept = [];
    for (const [network, zones] of byNetwork) {
      let types = {};
      try {
        types = await this.readRegister(
          network,
          zones.map((z) => z.zone),
          REGISTER.ZONE_TYPE,
        );
      } catch (err) {
        this.logger?.warn(`Zone types of network ${network} could not be read: ${err.message}`);
      }
      for (const zone of zones) {
        const type = types[zone.zone];
        const declared = site.some((s) => s.network === zone.network && s.zone === zone.zone);
        if (type ? isSetpointZone(type[1]) : declared) {
          kept.push(zone);
        }
      }
    }
    kept.sort((a, b) => a.network - b.network || a.zone - b.zone);
    this.zones = kept;
    return kept;
  }

  async zoneList() {
    return this.zones ?? this.loadZones();
  }

  networks(zones) {
    const map = new Map();
    for (const { network, zone } of zones) {
      map.set(network, [...(map.get(network) ?? []), zone]);
    }
    return map;
  }

  // --- The requests of the bridge -------------------------------------------

  async configsFile() {
    const zones = await this.loadZones();
    const rooms = [...new Set(zones.map((z) => z.room).filter(Boolean))];
    return {
      endpoints: zones.map((z) => ({
        id_device: z.network,
        id_endpoint: z.zone,
        name: `Zone ${z.network}.${z.zone}`,
        first_usage: 'hvac',
        last_usage: 'electric',
      })),
      groups: rooms.map((name, index) => ({ id: index + 1, name, usage: 'hvac' })),
    };
  }

  async groupsFile() {
    const zones = await this.zoneList();
    const rooms = [...new Set(zones.map((z) => z.room).filter(Boolean))];
    return {
      groups: rooms.map((name, index) => ({
        id: index + 1,
        devices: zones
          .filter((z) => z.room === name)
          .map((z) => ({ id: z.network, endpoints: [{ id: z.zone }] })),
      })),
    };
  }

  async devicesMeta() {
    const zones = await this.zoneList();
    return [...this.networks(zones)].map(([network, list]) => ({
      id: network,
      endpoints: list.map((zone) => ({ id: zone, error: 0, metadata: ZONE_META })),
    }));
  }

  async devicesData() {
    const zones = await this.zoneList();
    const result = [];
    for (const [network, list] of this.networks(zones)) {
      const data = new Map(list.map((zone) => [zone, []]));
      // A register that does not answer leaves its values out: the bridge
      // keeps the last known ones.
      const setpoints = await this.readRegister(network, list, REGISTER.SETPOINT_MODE).catch(
        (err) => {
          this.logger?.warn(err.message);
          return {};
        },
      );
      for (const [zone, [setpoint, mode]] of Object.entries(setpoints)) {
        data
          .get(Number(zone))
          ?.push(
            { name: 'setpoint', value: setpointFromByte(setpoint) },
            { name: 'hvacMode', value: MODE_TO_HVAC[mode & 7] ?? null },
          );
      }
      const temperatures = await this.readRegister(network, list, REGISTER.TEMPERATURE).catch(
        (err) => {
          this.logger?.warn(err.message);
          return {};
        },
      );
      for (const [zone, value] of Object.entries(temperatures)) {
        const { temperature, sensorFault } = decodeTemperature(value);
        data
          .get(Number(zone))
          ?.push(
            { name: 'temperature', value: temperature },
            { name: 'tempSensorDefect', value: sensorFault },
          );
      }
      result.push({
        id: network,
        endpoints: [...data].map(([zone, values]) => ({ id: zone, error: 0, data: values })),
      });
    }
    return result;
  }

  // Same sequences as the MyAterno app: the override duration goes back to 0
  // ("permanent"), then the order. Writing a setpoint also puts the zone back
  // in normal mode, as the app does.
  async writeZone(network, zone, entries) {
    for (const { name, value } of entries) {
      if (name === 'setpoint') {
        const celsius = Number(value);
        if (!Number.isFinite(celsius)) {
          throw new Error(`Invalid setpoint: ${value}`);
        }
        await this.writeRegister(network, zone, REGISTER.DURATION, [0, 0]);
        await this.writeRegister(network, zone, REGISTER.ORDER, [
          setpointToByte(celsius),
          MODE.NORMAL,
        ]);
      } else if (name === 'hvacMode' && value in HVAC_TO_MODE) {
        await this.writeRegister(network, zone, REGISTER.DURATION, [0, 0]);
        await this.writeRegister(network, zone, REGISTER.ORDER, [
          KEEP_SETPOINT,
          HVAC_TO_MODE[value],
        ]);
      } else {
        throw new Error(`PUT ${name} failed: HTTP 400 (not supported by the MyAterno box)`);
      }
    }
    return null;
  }

  async request(method, url, body) {
    if (!this.connected) {
      throw new Error('Not connected to the box');
    }
    const route = `${method} ${url}`;
    if (route === 'GET /info') {
      return { productName: this.identity };
    }
    if (route === 'GET /ping') {
      await this.ping();
      return null;
    }
    if (route === 'POST /refresh/all') {
      return null; // reads go to the thermostats anyway
    }
    if (route === 'GET /configs/file') {
      return this.configsFile();
    }
    if (route === 'GET /groups/file') {
      return this.groupsFile();
    }
    if (route === 'GET /devices/meta') {
      return this.devicesMeta();
    }
    if (route === 'GET /devices/data') {
      return this.devicesData();
    }
    const write = /^PUT \/devices\/(\d+)\/endpoints\/(\d+)\/data$/.exec(route);
    if (write && Array.isArray(body)) {
      return this.writeZone(Number(write[1]), Number(write[2]), body);
    }
    throw new Error(`${route} failed: HTTP 404`);
  }

  get(url) {
    return this.request('GET', url);
  }

  put(url, body) {
    return this.request('PUT', url, body);
  }

  post(url, body) {
    return this.request('POST', url, body);
  }
}
