// -----------------------------------------------------------------------------
// The MyAterno wire format, against frames captured on a real box
// (ATERNOv01.09.01). In the answers, the 3 bytes identifying the radio
// installation were replaced by zeros (and the checksum recomputed).
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  KEEP_SETPOINT,
  MODE,
  REGISTER,
  checksumOk,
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
  withChecksum,
} from '../src/myaterno/protocol.js';
import { parseSite } from '../src/myaterno/site.js';
import { SITE_XML } from './helpers/fakeMyAterno.js';

const hex = (text) => Buffer.from(text.replace(/\s+/g, ''), 'hex');

// Zero the installation id (bytes 9-11) of a captured answer.
function anonymized(text) {
  const frame = hex(text);
  frame.fill(0, 9, 12);
  return withChecksum(frame.subarray(0, -2));
}

test('the checksum is the two-complement of the byte sum', () => {
  assert.deepEqual(keepAliveFrame(), hex('0a 00 82 00 00 00 00 00 ff 74'));
  assert.ok(checksumOk(hex('04 06 ff f6')));
  assert.ok(!checksumOk(hex('04 06 ff f5')));
});

test('builds the frames the MyAterno app sends', () => {
  assert.equal(networksFrame().toString('hex'), '0a00800a00000000ff6c');
  // Read setpoint + mode of zones 0-3 of network 4.
  assert.deepEqual(
    registerFrame(4, [0, 1, 2, 3], REGISTER.SETPOINT_MODE),
    hex(
      '1e 00 01 01 04 00 00 00 08 00 00 00 84 05 98 00 00 00 00 00 00 0f 00 00 16 11 00 00 fe 7d',
    ),
  );
  // Override duration 0, then setpoint 18.5 °C, of zone 2.
  assert.deepEqual(
    registerFrame(4, [2], REGISTER.DURATION, { 2: [0, 0] }),
    hex(
      '24 00 01 01 04 00 00 00 08 00 00 00 84 05 98 00 00 00 00 00 00 04 00 08 16 61 00 00 00 00 00 00 00 00 fe 2a',
    ),
  );
  assert.deepEqual(
    registerFrame(4, [2], REGISTER.ORDER, { 2: [setpointToByte(18.5), MODE.NORMAL] }),
    hex(
      '24 00 01 01 04 00 00 00 08 00 00 00 84 05 98 00 00 00 00 00 00 04 00 08 16 31 00 00 00 00 00 00 25 00 fe 35',
    ),
  );
  // Mode absence, setpoint unchanged.
  assert.deepEqual(
    registerFrame(4, [2], REGISTER.ORDER, { 2: [KEEP_SETPOINT, MODE.ABSENCE] }),
    hex(
      '24 00 01 01 04 00 00 00 08 00 00 00 84 05 98 00 00 00 00 00 00 04 00 08 16 31 00 00 00 00 00 00 ff 02 fd 59',
    ),
  );
});

test('the login frame carries the password then the brand', () => {
  const frame = loginFrame('s3cr3t-pw');
  assert.deepEqual(
    frame,
    hex('1c 00 82 02 00 00 00 00 11 0a 73 33 63 72 33 74 2d 70 77 07 41 74 65 72 6e 6f f9 9f'),
  );
  assert.ok(checksumOk(frame));
});

test('reads the answers of the real box', () => {
  assert.equal(
    parseLogin(
      hex('1b 06 82 02 00 00 00 00 11 00 41 54 45 52 4e 4f 76 30 31 2e 30 39 2e 30 31 fb 84'),
    ),
    'ATERNOv01.09.01',
  );
  assert.deepEqual(
    parseNetworks(
      hex(
        '23 06 80 0a 00 00 00 00 19 00 00 00 00 00 00 00 00 0f 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 ff 25',
      ),
    ),
    { 4: [0, 1, 2, 3] },
  );

  const types = parseRegister(
    anonymized(
      '26 06 01 01 04 00 0a 00 08 5b 82 e8 84 05 98 00 00 0f 00 0f 00 0f 00 31 16 01 0f 00 01 e1 01 e1 01 e1 01 e1 f8 ca',
    ),
  );
  assert.deepEqual(types.register, REGISTER.ZONE_TYPE);
  assert.ok(Object.values(types.values).every(([, type]) => isSetpointZone(type)));

  const setpoints = parseRegister(
    anonymized(
      '26 06 01 01 04 00 0a 00 08 5b 82 e8 84 05 98 00 00 0f 00 0f 00 0f 00 31 16 11 0f 00 26 10 26 10 24 00 23 00 fb 8f',
    ),
  );
  assert.equal(setpoints.network, 4);
  assert.equal(setpoints.write, false);
  assert.deepEqual(setpoints.register, REGISTER.SETPOINT_MODE);
  assert.deepEqual(setpoints.values, { 0: [38, 0x10], 1: [38, 0x10], 2: [36, 0], 3: [35, 0] });
  assert.equal(setpointFromByte(38), 19);
  assert.equal(setpointFromByte(35), 17.5);

  const temperatures = parseRegister(
    anonymized(
      '26 06 01 01 04 00 0a 00 08 5b 82 e8 84 05 98 00 00 0f 00 0f 00 0f 00 31 15 11 0f 00 55 07 55 07 77 07 d1 06 fa 36',
    ),
  );
  assert.deepEqual(temperatures.register, REGISTER.TEMPERATURE);
  assert.deepEqual(decodeTemperature(temperatures.values[0]), {
    temperature: 18.77,
    sensorFault: false,
  });
  assert.deepEqual(decodeTemperature(temperatures.values[3]), {
    temperature: 17.45,
    sensorFault: false,
  });

  // In absence the box applies its own setpoint (7 °C) and flags frost protection.
  const absence = parseRegister(
    anonymized(
      '24 06 01 01 04 00 0a 00 08 5b 82 e8 84 05 98 00 00 0f 00 0f 00 04 00 21 16 11 04 00 00 00 00 00 0e 22 fc 3a',
    ),
  );
  assert.deepEqual(absence.values, { 2: [14, 0x22] });
  assert.equal(absence.values[2][1] & 7, MODE.ABSENCE);

  // A write is echoed with the write flag, without values.
  const echo = parseRegister(
    anonymized(
      '24 06 01 01 04 00 0a 00 08 5b 82 e8 84 05 98 00 00 0f 00 0f 00 04 00 29 16 31 04 00 00 00 00 00 25 00 fc 1d',
    ),
  );
  assert.equal(echo.write, true);
  assert.deepEqual(echo.register, REGISTER.ORDER);
});

test('acknowledgements, refusals and odd frames', () => {
  assert.ok(isAck(hex('04 06 ff f6')));
  assert.ok(isRefused(hex('0a 0f 82 02 00 00 00 00 ff 63')));
  assert.equal(parseLogin(hex('04 06 ff f6')), null);
  assert.equal(parseNetworks(hex('04 06 ff f6')), null);
  assert.equal(parseRegister(hex('04 06 ff f6')), null);
});

test('temperatures and setpoints at the edges', () => {
  assert.deepEqual(decodeTemperature([0x00, 0x80]), { temperature: null, sensorFault: false });
  assert.deepEqual(decodeTemperature([0xff, 0x7f]), { temperature: null, sensorFault: true });
  assert.deepEqual(decodeTemperature([0x01, 0x80]), { temperature: null, sensorFault: true });
  assert.deepEqual(decodeTemperature([0x0c, 0xfe]), { temperature: -5, sensorFault: false });
  assert.equal(setpointFromByte(244), null); // a fil-pilote order, not degrees
  assert.equal(setpointToByte(19.3), 39);
  assert.equal(setpointToByte(150), 240);
  assert.ok(!isSetpointZone(0x08)); // on/off zone
});

test('reads the zones and the rooms of TYDOM.dat', () => {
  assert.deepEqual(parseSite(SITE_XML).zones, [
    { network: 4, zone: 1, name: 'Product 2', room: 'salon' },
    { network: 4, zone: 3, name: 'Product 1', room: 'chambre parents' },
    { network: 4, zone: 0, name: 'Product 1', room: 'salon' },
    { network: 4, zone: 2, name: 'Product 1', room: 'mezzanine' },
  ]);
  assert.deepEqual(
    parseSite('<site><device id="mesh.1.2" type="X3D HVAC" name="S&amp;B" /></site>').zones,
    [{ network: 1, zone: 2, name: 'S&B', room: null }],
  );
  assert.deepEqual(parseSite('not xml').zones, []);
  assert.deepEqual(parseSite(undefined).zones, []);
});
