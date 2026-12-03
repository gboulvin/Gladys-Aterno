// -----------------------------------------------------------------------------
// The MyAterno box end to end: the real MyAternoClient against a simulated
// box on the loopback interface (helpers/fakeMyAterno.js), then the whole
// integration on top of it, against the fake Gladys of the SDK.
// -----------------------------------------------------------------------------

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGladys } from '@gladysassistant/integration-sdk/testing';
import { createApp } from '../src/app.js';
import { AternoBridge, REASON, UNREACHABLE } from '../src/bridge.js';
import { normalizeConfig } from '../src/config.js';
import { MyAternoClient } from '../src/myaterno/client.js';
import { REGISTER } from '../src/myaterno/protocol.js';
import { TydomAuthError } from '../src/tydom/client.js';
import { IDENTITY, PASSWORD, startFakeMyAterno } from './helpers/fakeMyAterno.js';
import { settle, silentLogger } from './helpers/app.js';

const keepAlive = setInterval(() => {}, 1000);
after(() => clearInterval(keepAlive));

const MAC = '001A25ABCDEF';
const PREFIX = 'ext:test-integration:radiator:001a25abcdef';
const CONFIG = { box_model: 'myaterno', mac: MAC, password: PASSWORD, host: '127.0.0.1' };

const clientFor = (box, options = {}) =>
  new MyAternoClient({
    host: '127.0.0.1',
    port: box.port,
    sitePort: box.sitePort,
    password: PASSWORD,
    secure: false,
    requestTimeout: 300,
    keepAliveInterval: 0,
    ...options,
  });

// What createApp needs to reach the simulated box instead of a real one.
const createClientFor = (box) => (options) =>
  clientFor(box, { password: options.password, logger: options.logger });

// --- The client --------------------------------------------------------------

test('authenticates and reads the zones, rooms and states', async () => {
  const box = await startFakeMyAterno();
  const client = clientFor(box);
  try {
    await client.connect();
    assert.equal(client.connected, true);
    assert.deepEqual(await client.get('/info'), { productName: IDENTITY });

    const configFile = await client.get('/configs/file');
    assert.deepEqual(
      configFile.endpoints.map((e) => [e.id_device, e.id_endpoint, e.name]),
      [
        [4, 0, 'Zone 4.0'],
        [4, 1, 'Zone 4.1'],
        [4, 2, 'Zone 4.2'],
        [4, 3, 'Zone 4.3'],
      ],
    );
    assert.deepEqual(
      configFile.groups.map((g) => g.name),
      ['salon', 'mezzanine', 'chambre parents'],
    );
    const groups = await client.get('/groups/file');
    assert.deepEqual(groups.groups[0].devices, [
      { id: 4, endpoints: [{ id: 0 }] },
      { id: 4, endpoints: [{ id: 1 }] },
    ]);

    const [network] = await client.get('/devices/data');
    const values = Object.fromEntries(
      network.endpoints.map((e) => [
        e.id,
        Object.fromEntries(e.data.map((d) => [d.name, d.value])),
      ]),
    );
    assert.deepEqual(values[0], {
      setpoint: 19,
      hvacMode: 'NORMAL',
      temperature: 18.77,
      tempSensorDefect: false,
    });
    assert.equal(values[3].setpoint, 17.5);

    const meta = await client.get('/devices/meta');
    assert.ok(
      meta[0].endpoints[0].metadata.some((m) => m.name === 'setpoint' && m.permission === 'rw'),
    );
  } finally {
    client.close();
    await box.stop();
  }
});

test('writes setpoint and mode with the sequence of the MyAterno app', async () => {
  const box = await startFakeMyAterno();
  const client = clientFor(box);
  try {
    await client.connect();
    await client.get('/configs/file');
    await client.put('/devices/4/endpoints/2/data', [{ name: 'setpoint', value: 18.5 }]);
    await client.put('/devices/4/endpoints/2/data', [{ name: 'hvacMode', value: 'ANTI_FROST' }]);
    await client.put('/devices/4/endpoints/3/data', [{ name: 'hvacMode', value: 'STOP' }]);
    assert.deepEqual(box.writes(), [
      { zone: 2, register: REGISTER.DURATION, value: [0, 0] },
      { zone: 2, register: REGISTER.ORDER, value: [37, 0] },
      { zone: 2, register: REGISTER.DURATION, value: [0, 0] },
      { zone: 2, register: REGISTER.ORDER, value: [255, 2] },
      { zone: 3, register: REGISTER.DURATION, value: [0, 0] },
      { zone: 3, register: REGISTER.ORDER, value: [255, 1] },
    ]);
    assert.equal(box.zones[2].setpoint, 37);
    await assert.rejects(
      client.put('/devices/4/endpoints/2/data', [{ name: 'boostOn', value: true }]),
      /not supported/,
    );
  } finally {
    client.close();
    await box.stop();
  }
});

test('a refused password is an authentication error', async () => {
  const box = await startFakeMyAterno();
  const client = clientFor(box, { password: 'wrong' });
  try {
    await assert.rejects(client.connect(), TydomAuthError);
    assert.equal(client.connected, false);
  } finally {
    client.close();
    await box.stop();
  }
});

test('ignores bare acknowledgements, and copes with a silent or missing box', async () => {
  const box = await startFakeMyAterno();
  box.ackFirst = true;
  const client = clientFor(box);
  try {
    await client.connect();
    assert.equal((await client.get('/configs/file')).endpoints.length, 4);

    box.silent = true;
    await assert.rejects(client.get('/ping'), /no answer/);
    // A register that does not answer leaves its values out instead of failing.
    const [network] = await client.get('/devices/data');
    assert.ok(network.endpoints.every((e) => e.data.length === 0));
  } finally {
    client.close();
    await box.stop();
  }
  await assert.rejects(clientFor(box).connect());
});

test('without TYDOM.dat the zones come from the box, unnamed', async () => {
  const box = await startFakeMyAterno({ site: null });
  const client = clientFor(box);
  try {
    await client.connect();
    const configFile = await client.get('/configs/file');
    assert.equal(configFile.endpoints.length, 4);
    assert.deepEqual(configFile.groups, []);
  } finally {
    client.close();
    await box.stop();
  }
});

test('a lost connection rejects the requests and emits close', async () => {
  const box = await startFakeMyAterno();
  const client = clientFor(box);
  await client.connect();
  const closed = new Promise((resolve) => client.once('close', resolve));
  box.disconnect();
  await closed;
  assert.equal(client.connected, false);
  await assert.rejects(client.get('/devices/data'), /Not connected/);
  await box.stop();
});

// --- The bridge ----------------------------------------------------------------

test('the MyAterno box needs its local address and never goes to the cloud', async () => {
  const created = [];
  const bridge = new AternoBridge({
    createClient: (options) => {
      created.push(options);
      throw new Error('not reachable');
    },
    retryDelays: [60_000],
  });
  await bridge.start(normalizeConfig({ ...CONFIG, host: '' }));
  assert.deepEqual(bridge.status, {
    transport: UNREACHABLE,
    degraded: false,
    reason: REASON.HOST_REQUIRED,
  });
  assert.equal(created.length, 0);

  await bridge.start(normalizeConfig(CONFIG));
  assert.deepEqual(
    created.map((o) => [o.transport, o.host, o.model]),
    [['local', '127.0.0.1', 'myaterno']],
  );
  bridge.stop();
});

// --- The integration -----------------------------------------------------------

async function startMyAternoApp(box, config = CONFIG) {
  const gladys = createFakeGladys({ config });
  const integration = createApp(gladys, {
    createClient: createClientFor(box),
    logger: silentLogger,
    confirmDelay: 5,
    retryDelays: [20],
  });
  await gladys.connect();
  await settle(100);
  return { gladys, ...integration };
}

test('publishes the zones of the MyAterno box as Gladys devices, with their states', async () => {
  const box = await startFakeMyAterno();
  const { gladys, stop } = await startMyAternoApp(box);
  try {
    assert.deepEqual(
      gladys.fake.discoveredDevices.map((d) => [d.external_id, d.name]),
      [
        [`${PREFIX}-4-0`, 'salon - Zone 4.0'],
        [`${PREFIX}-4-1`, 'salon - Zone 4.1'],
        [`${PREFIX}-4-2`, 'mezzanine - Zone 4.2'],
        [`${PREFIX}-4-3`, 'chambre parents - Zone 4.3'],
      ],
    );
    assert.ok(gladys.fake.requests.every((r) => r.status < 400));
    const features = gladys.fake.discoveredDevices[0].features.map((f) =>
      f.external_id.split(':').pop(),
    );
    assert.deepEqual(features, ['target-temperature', 'temperature', 'mode', 'frost-protection']);

    const state = (zone, key) => gladys.fake.lastState(`${PREFIX}-4-${zone}:${key}`);
    assert.equal(state(0, 'target-temperature'), 19);
    assert.equal(state(0, 'temperature'), 18.77);
    assert.equal(state(0, 'mode'), 1);
    assert.equal(state(3, 'target-temperature'), 17.5);
    assert.deepEqual(gladys.fake.connectionStatus, { connected: true });
    assert.equal(gladys.fake.transports.at(-1).transport, 'local');
  } finally {
    stop();
    await box.stop();
  }
});

test('Gladys commands reach the MyAterno box, and the read-back is published', async () => {
  const box = await startFakeMyAterno();
  const { gladys, stop } = await startMyAternoApp(box);
  try {
    const device = gladys.fake.discoveredDevices[2];
    const feature = (key) => device.features.find((f) => f.external_id.endsWith(`:${key}`));

    assert.deepEqual(await gladys.fake.setValue(device, feature('target-temperature'), 20.5), {
      success: true,
    });
    await settle(100);
    assert.equal(box.zones[2].setpoint, 41);
    assert.equal(gladys.fake.lastState(`${PREFIX}-4-2:target-temperature`), 20.5);

    assert.deepEqual(await gladys.fake.setValue(device, feature('frost-protection'), 1), {
      success: true,
    });
    await settle(100);
    assert.equal(gladys.fake.lastState(`${PREFIX}-4-2:frost-protection`), 1);

    assert.deepEqual(await gladys.fake.setValue(device, feature('mode'), 0), { success: true });
    await settle(100);
    assert.equal(gladys.fake.lastState(`${PREFIX}-4-2:mode`), 0);

    const test = await gladys.fake.action('test_connection');
    assert.match(test.data.message.en, /^Connected locally to ATERNOv01\.09\.01 at 127\.0\.0\.1/);
  } finally {
    stop();
    await box.stop();
  }
});

test('the scene actions and the widgets work on the MyAterno box', async () => {
  const box = await startFakeMyAterno();
  const { gladys, stop } = await startMyAternoApp(box);
  try {
    const ack = await gladys.fake.sceneAction('set_temperature', { temperature: 18 });
    assert.deepEqual(ack.data.outputs, { updated: 4 });
    assert.ok(Object.values(box.zones).every((zone) => zone.setpoint === 36));

    const widget = await gladys.fake.widgetGet('aterno_overview', { settings: {} });
    assert.equal(widget.success, true);
    const tiles = widget.data.content.components.filter((c) => c.type === 'value');
    assert.equal(tiles[0].value, '4/4');
  } finally {
    stop();
    await box.stop();
  }
});

test('without its local address, the MyAterno box says so', async () => {
  const box = await startFakeMyAterno();
  const { gladys, stop } = await startMyAternoApp(box, { ...CONFIG, host: '' });
  try {
    assert.equal(gladys.fake.connectionStatus.connected, false);
    assert.match(gladys.fake.connectionStatus.message.fr, /adresse IP locale/);
    assert.equal(box.received.length, 0);
  } finally {
    stop();
    await box.stop();
  }
});
