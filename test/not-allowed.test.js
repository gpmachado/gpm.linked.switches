'use strict';

const test = require('node:test');
const assert = require('node:assert');
const HomeyAPIError = require('homey-api/lib/HomeyAPI/HomeyAPIError');
const { makeSyncGroup, makeDevice, requireWithHomey } = require('./support');

const SwitchMasterDevice = requireWithHomey('../drivers/switch-master/device');

// From Homey 13.7.1 on, a device the user did not allow for this app answers 403.
const notAllowed = () => new HomeyAPIError({ error: 'Device Not Allowed' }, 403);

// Two failed subscribes, far enough apart to treat a device as deleted from Homey.
async function failTwice(device) {
  for (let i = 0; i < 2; i++) {
    for (const failure of device._subscribeFailures.values()) failure.firstFailAt -= 6 * 60 * 1000;
    await device.reloadConfiguration();
  }
}

test('Linked Switch: a device that is not allowed stays in the group, which says so', async () => {
  const group = await makeSyncGroup({ virtual: false, state: { a: false, b: false, c: false } });
  const { device } = group;
  group.storeData.deviceNames = { c: 'Hall' };
  const messages = [];
  const reports = [];
  device.setUnavailable = async message => { messages.push(message); };
  device.homey.__ = key => `{count} ${key}`;
  device.homey.app.addSyncReport = report => reports.push(report);
  const api = await device._api();
  const getDevice = api.devices.getDevice;
  api.devices.getDevice = async ({ id }) => {
    if (id === 'c') throw notAllowed();
    return getDevice({ id });
  };

  await failTwice(device);

  assert.deepStrictEqual(group.storeData.deviceIds, ['a', 'b', 'c']);
  assert.strictEqual(messages.at(-1), '1 error.not_allowed_devices');
  assert.deepStrictEqual(reports, []);
  assert.strictEqual(device._deviceNames.get('c'), 'Hall', 'the card keeps its name');

  // The health check does not retry it, and still looks after the other devices.
  let reloads = 0;
  const reload = device.reloadConfiguration;
  device.reloadConfiguration = async () => { reloads++; };
  device._lastResubscribeAt = 0;
  await device._verifyGroupHealth();
  assert.strictEqual(reloads, 0);
  device.reloadConfiguration = reload;

  // Allowed again: everything is back without a repair.
  api.devices.getDevice = getDevice;
  let available = 0;
  device.setAvailable = async () => { available++; };
  await device.reloadConfiguration();
  assert.strictEqual(device._listeners.size, 3);
  assert.strictEqual(available, 1);
});

test('Switch Master: a master or slave that is not allowed is neither removed nor reported as gone', async () => {
  const { device: base, reports } = makeDevice();
  const store = { masterDeviceId: 'm', deviceIds: ['s1', 's2', 's3'] };
  const blocked = new Set(['m', 's3']);
  const messages = [];
  const api = { devices: { getDevice: async ({ id }) => {
    if (blocked.has(id)) throw notAllowed();
    return { id, name: id, available: true, makeCapabilityInstance: () => ({ value: false, destroy() {} }) };
  } } };
  const master = new SwitchMasterDevice();
  Object.assign(master, {
    homey: { ...base.homey, __: key => `{count} ${key}`, settings: { get() {} }, app: { ...base.homey.app, getHomeyAPI: async () => api, _isSettingEnabled: (v, d) => d } },
    getStoreValue: key => store[key],
    setStoreValue: async (key, value) => { store[key] = value; },
    getCapabilities: () => [],
    hasCapability: () => true,
    addCapability: async () => {},
    removeCapability: async () => {},
    getCapabilityValue: () => null,
    setCapabilityValue: async () => {},
    setCapabilityOptions: async () => {},
    registerCapabilityListener: () => {},
    setSettings: async () => {},
    setAvailable: async () => { messages.push('available'); },
    setUnavailable: async message => { messages.push(message); },
    error: () => {},
  });
  await master.onInit();
  master._disposeGroupState();

  await failTwice(master);

  assert.deepStrictEqual(store.deviceIds, ['s1', 's2', 's3']);
  assert.strictEqual(messages.at(-1), '2 error.not_allowed_devices');
  assert.deepStrictEqual(reports, []);

  blocked.clear();
  await master.reloadConfiguration();
  assert.strictEqual(messages.at(-1), 'available');
});
