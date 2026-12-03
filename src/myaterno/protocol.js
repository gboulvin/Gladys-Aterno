// -----------------------------------------------------------------------------
// Wire format of the older MyAterno box (a Delta Dore Tydom 1.0 gateway with
// an early firmware): binary X3D frames inside a TLS socket on port 54321.
//
// Learnt from the MyAterno Android app (interoperability, no code copied) and
// checked against a real box (ATERNOv01.09.01): authentication, zone
// discovery, register reads, setpoint and mode writes.
//
// Frame: byte 0 = total length (checksum included), byte 1 = status in the
// answers (6 = accepted, 15 and above = refused), then the payload, then a
// 16-bit checksum: two's complement of the sum of the previous bytes, big
// endian. A frame is at most 100 bytes.
// -----------------------------------------------------------------------------

export const STATUS_OK = 6;
export const STATUS_ERROR = 15;

// The brand the MyAterno app sends with the password.
const BRAND = 'Aterno';

// X3D registers (group, sub-register), as the app uses them.
export const REGISTER = {
  ZONE_TYPE: [22, 0x00],
  SETPOINT_MODE: [22, 0x10], // read: setpoint + operating mode + flags
  ORDER: [22, 0x30], // write: setpoint and/or mode
  DURATION: [22, 0x60], // write: override duration in minutes (0 = permanent)
  TEMPERATURE: [21, 0x10], // read: room temperature, hundredths of °C
};

// Operating mode, low 3 bits of the second byte of SETPOINT_MODE / ORDER.
export const MODE = { NORMAL: 0, STOP: 1, ABSENCE: 2, KEEP: 7 };
// Setpoint byte meaning "leave it as it is" in an ORDER write.
export const KEEP_SETPOINT = 255;
// Flags, high bits of the second byte of SETPOINT_MODE.
export const FLAG = { TEMPORARY: 8, HEATING: 16, ANTI_FROST: 32, BOOST: 64 };

// Room temperature values that are not temperatures.
const TEMPERATURE_NONE = 0x8000;
const TEMPERATURE_SHORT_CIRCUIT = 0x7fff;
const TEMPERATURE_OPEN_CIRCUIT = 0x8001;

/** Append the checksum to a payload whose byte 0 already holds the total length. */
export function withChecksum(payload) {
  const sum = payload.reduce((total, byte) => total + byte, 0);
  const check = -sum & 0xffff;
  return Buffer.from([...payload, check >> 8, check & 0xff]);
}

export function checksumOk(frame) {
  if (frame.length < 3) {
    return false;
  }
  const sum = frame.subarray(0, -2).reduce((total, byte) => total + byte, 0);
  return (-sum & 0xffff) === frame.readUInt16BE(frame.length - 2);
}

const le16 = (frame, index) => frame[index] | (frame[index + 1] << 8);

/** Authentication: the password of the box, then the brand. */
export function loginFrame(password) {
  const pwd = Buffer.from(password, 'utf8');
  const brand = Buffer.from(BRAND, 'utf8');
  const n = pwd.length;
  const frame = new Uint8Array(n + 10 + brand.length + 1);
  frame[n + 10] = brand.length + 1;
  frame.set(brand, n + 11);
  frame[0] = (frame.length + 2) & 0xff;
  frame[2] = 0x82;
  frame[3] = 0x02;
  frame[8] = (frame.length - 9) & 0xff;
  frame[9] = (n + 1) & 0xff;
  frame.set(pwd, 10);
  return withChecksum(frame);
}

/** Keep-alive, answered by a bare acknowledgement. */
export function keepAliveFrame() {
  return withChecksum(new Uint8Array([10, 0, 0x82, 0, 0, 0, 0, 0]));
}

/** The radio networks and the devices on each of them. */
export function networksFrame() {
  return withChecksum(new Uint8Array([10, 0, 0x80, 0x0a, 0, 0, 0, 0]));
}

/**
 * Read a register of some zones of a network, or write it when `values`
 * ({ zone: [byte0, byte1] }) is given.
 */
export function registerFrame(network, zones, [group, sub], values) {
  const mask = zones.reduce((bits, zone) => bits | (1 << zone), 0);
  const slots = values ? Math.max(...Object.keys(values).map(Number)) + 1 : 0;
  const frame = new Uint8Array(28 + 2 * slots);
  frame[0] = (30 + 2 * slots) & 0xff;
  frame[2] = 1;
  frame[3] = 1;
  frame[4] = network;
  frame[8] = 8;
  frame[12] = (network + 0x80) & 0xff;
  frame[13] = 5;
  frame[14] = 0x98;
  frame[21] = mask & 0xff;
  frame[22] = (mask >> 8) & 0xff;
  if (values) {
    frame[23] |= 8;
  }
  frame[24] = group;
  frame[25] = 1 | sub;
  for (const [zone, [low, high]] of Object.entries(values ?? {})) {
    frame[28 + 2 * zone] = low;
    frame[29 + 2 * zone] = high;
  }
  return withChecksum(frame);
}

export const isAck = (frame) => frame.length === 4;
export const isRefused = (frame) => frame.length > 1 && frame[1] >= STATUS_ERROR;

/** The answer to the authentication: the identity of the box, e.g. 'ATERNOv01.09.01'. */
export function parseLogin(frame) {
  if (frame.length <= 11 || frame[2] !== 0x82 || frame[3] !== 0x02) {
    return null;
  }
  const size = Math.max(0, frame[8] - 2);
  return frame
    .subarray(10, Math.min(10 + size, frame.length - 2))
    .toString('utf8')
    .replace(/\0+$/, '');
}

/** The answer to networksFrame(): { network: [zones] }, empty networks left out. */
export function parseNetworks(frame) {
  if (frame.length <= 10 || frame[2] !== 0x80 || frame[3] !== 0x0a) {
    return null;
  }
  const networks = {};
  const count = Math.floor((frame[8] - 1) / 2);
  for (let network = 0; network < count; network += 1) {
    const at = 9 + 2 * network;
    if (at + 1 >= frame.length - 2) {
      break;
    }
    const mask = le16(frame, at);
    const zones = [];
    for (let zone = 0; zone < 16; zone += 1) {
      if ((mask >> zone) & 1) {
        zones.push(zone);
      }
    }
    if (zones.length > 0) {
      networks[network] = zones;
    }
  }
  return networks;
}

/**
 * An answer to registerFrame(): the register, whether it echoes a write, and
 * the two bytes of every zone the box answered for.
 */
export function parseRegister(frame) {
  if (frame.length < 30 || frame[2] !== 1 || frame[3] !== 1) {
    return null;
  }
  const i = frame[8];
  if (frame.length < i + 22) {
    return null;
  }
  const requested = le16(frame, i + 13);
  const capable = le16(frame, i + 18);
  const write = (frame[i + 15] & 8) === 8;
  const values = {};
  if (!write) {
    for (let zone = 0; zone < 16; zone += 1) {
      const at = i + 20 + 2 * zone;
      if ((requested >> zone) & 1 && (capable >> zone) & 1 && at + 1 < frame.length - 2) {
        values[zone] = [frame[at], frame[at + 1]];
      }
    }
  }
  return {
    network: frame[4],
    register: [frame[i + 16], frame[i + 17] & 0xf0],
    write,
    values,
  };
}

/** Setpoint byte -> °C (half degrees); null for the fil-pilote orders. */
export const setpointFromByte = (byte) => (byte <= 240 ? byte / 2 : null);

/** °C -> setpoint byte, rounded to the half degree. */
export const setpointToByte = (celsius) => Math.max(0, Math.min(240, Math.round(celsius * 2)));

/** Room temperature register -> { temperature, sensorFault }. */
export function decodeTemperature([low, high]) {
  const raw = low | (high << 8);
  if (raw === TEMPERATURE_NONE) {
    return { temperature: null, sensorFault: false };
  }
  if (raw === TEMPERATURE_SHORT_CIRCUIT || raw === TEMPERATURE_OPEN_CIRCUIT) {
    return { temperature: null, sensorFault: true };
  }
  return { temperature: (raw >= 0x8000 ? raw - 0x10000 : raw) / 100, sensorFault: false };
}

/** Heating zones: the zone types that carry a setpoint in degrees. */
export const isSetpointZone = (type) => [0, 1, 3, 12].includes(type & 31);
