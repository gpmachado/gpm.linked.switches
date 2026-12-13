'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { makeSyncGroup } = require('./support');

// Every health check runs well after the 60 s re-subscribe cooldown and the last heal
// (so the heal may retry, and a device it did not fix may be notified).
function nextCycle(group) {
  group.device._lastResubscribeAt -= 61000;
  for (const info of group.device._activeDesyncs.values()) {
    if (info.lastHealAt) info.lastHealAt -= 61000;
  }
  return group.device._verifyGroupHealth();
}

test('a device that came back out of step gets the group state, and the group is left alone', async () => {
  const state = { a: false, b: false };
  const group = await makeSyncGroup({ virtual: false, state });

  state.b = true; // it returned still ON after missing the OFF command
  await nextCycle(group);

  assert.deepStrictEqual(group.writes, [['b', false]]);
  assert.strictEqual(group.caps.onoff, false);
});

test('a device that stays out of step is re-subscribed and logged once, not every cycle', async () => {
  const state = { a: false, b: false };
  const group = await makeSyncGroup({ virtual: false, state, failWrites: ['b'] });
  let reloads = 0;
  const reload = group.device.reloadConfiguration.bind(group.device);
  group.device.reloadConfiguration = (...args) => { reloads++; return reload(...args); };
  const reports = [];
  group.device.homey.app.addSyncReport = report => reports.push(report);

  state.b = true; // the heal keeps failing: the device is unreachable
  for (let cycle = 0; cycle < 3; cycle++) await nextCycle(group);

  assert.strictEqual(reloads, 1);
  assert.strictEqual(reports.filter(report => report.hasError).length, 1);
});

test('a command queued for an offline device survives a re-subscribe', async () => {
  const group = await makeSyncGroup({ virtual: false, state: { a: false, b: false } });
  group.device._expectedStates.set('b', { value: false, timestamp: Date.now(), verified: false, offline: true });

  await group.device.reloadConfiguration();

  assert.strictEqual(group.device._expectedStates.get('b')?.offline, true);
});

test('a device that is unavailable is left alone until it is back', async () => {
  const state = { a: false, b: false };
  const group = await makeSyncGroup({ virtual: false, state });

  state.b = true;
  group.device._listeners.get('b').device.available = false;
  await group.device._verifyGroupHealth();

  assert.deepStrictEqual(group.writes, []);
});

test('a device that comes back on another value gets the command it missed', async () => {
  const state = { a: false, b: false };
  const group = await makeSyncGroup({ virtual: false, state });
  group.device._listeners.get('b').device.available = false;

  await group.device._propagate(true, null);
  group.device._listeners.get('b').device.available = true;
  group.writes.length = 0;

  await group.device._onLinkedDeviceChanged('b', 'b', false);

  assert.deepStrictEqual(group.writes, [['b', true]]);
  assert.ok(!group.device._expectedStates.get('b')?.offline);
});

test('a device back online on the value it missed no longer counts as pending', async () => {
  const group = await makeSyncGroup({ virtual: false, state: { a: false, b: false } });
  group.device._expectedStates.set('b', { value: false, timestamp: Date.now(), verified: false, offline: true });

  await nextCycle(group);

  assert.ok(!group.device._expectedStates.has('b'));
  assert.strictEqual(group.device.isGroupSynced(), true);
});

test('auto-heal sends the group state at the time it runs, not the one the desync was found with', async () => {
  const state = { a: false, b: false };
  const group = await makeSyncGroup({ virtual: false, state });

  // Found while the group was ON; the group has been switched OFF since, and b already is.
  await group.device._autoHeal([{ deviceId: 'b', name: 'b', expected: true, actual: false }]);

  assert.deepStrictEqual(group.writes, []);
});

test('a group from before 1.1.7 loses its per-device buttons and keeps its status lines', async () => {
  const group = await makeSyncGroup({
    virtual: false,
    state: { a: false, b: false },
    capabilities: ['linked_button.1', 'linked_button.2', 'subdevice_switch.1', 'subdevice_switch.2'],
  });

  assert.deepStrictEqual(group.capList.sort(), ['onoff', 'subdevice_switch.1', 'subdevice_switch.2']);
});

// Captures push notifications, with the texts they are built from.
function captureNotifications(group) {
  const notes = [];
  const texts = {
    'sync.notification_excerpt': 'Linked Switches "{group}": {devices}',
    'sync.notification_device': '{name} (is {actual}, expected {expected})',
    'sync.on': 'On',
    'sync.off': 'Off',
  };
  group.device.settings = { notify_on_desync: true };
  group.device.homey.__ = key => texts[key] || key;
  group.device.homey.notifications = { createNotification: async ({ excerpt }) => { notes.push(excerpt); } };
  return notes;
}

test('a device the heal fixes is not notified, and its recovery is logged once', async () => {
  const state = { a: false, b: false };
  const group = await makeSyncGroup({ virtual: false, state });
  const notes = captureNotifications(group);
  const reports = [];
  group.device.homey.app.addSyncReport = report => reports.push(report);

  state.b = true;
  await nextCycle(group); // found out of step, healed
  state.b = false; // the heal worked
  await nextCycle(group);

  assert.deepStrictEqual(notes, []);
  assert.strictEqual(reports.filter(report => report.hasError).length, 1);
  assert.strictEqual(reports.filter(report => report.devices.some(d => d.recovered)).length, 1);
  assert.strictEqual(group.device.isGroupSynced(), true);
});

test('a device the heal cannot fix is notified once, after the heal had time to work', async () => {
  const state = { a: false, b: false };
  const group = await makeSyncGroup({ virtual: false, state, failWrites: ['b'] });
  const notes = captureNotifications(group);

  state.b = true;
  await nextCycle(group); // found out of step, heal sent (and failed)
  assert.deepStrictEqual(notes, [], 'no notification before the heal had time to work');

  await nextCycle(group);
  await nextCycle(group);

  assert.deepStrictEqual(notes, ['Linked Switches "Group": b (is On, expected Off)']);
  assert.strictEqual(group.device.isGroupSynced(), false);
});

test('a desync found after a command is logged once, and its recovery once', async () => {
  const state = { a: true, b: false };
  const group = await makeSyncGroup({ virtual: true, state });
  const reports = [];
  group.device.homey.app.addSyncReport = report => reports.push(report);

  group.device._pendingReportContext = { trigger: 'Virtual Switch', value: true };
  group.device._expectedStates.set('b', { value: true, timestamp: Date.now(), verified: false });
  await group.device._verifyRecentPropagation(); // b did not follow the command
  await new Promise(resolve => setImmediate(resolve));

  await nextCycle(group); // still out of step: no second failure entry
  state.b = true;
  await nextCycle(group); // back in step

  assert.strictEqual(reports.filter(report => report.hasError).length, 1);
  assert.strictEqual(reports.filter(report => report.devices.some(d => d.recovered)).length, 1);
});

test('a device with an unknown state is notified as "?", not "Off"', async () => {
  const group = await makeSyncGroup({ virtual: true, state: { a: true, b: true } });
  const notes = captureNotifications(group);
  group.device._activeDesyncs.set('b', { expected: true, actual: null, startedAt: Date.now(), repeatCount: 0, checked: true, lastHealAt: Date.now() - 60000, notified: false });

  await group.device._notifyDesynced([{ deviceId: 'b', name: 'b', expected: true, actual: null }]);

  assert.deepStrictEqual(notes, ['Linked Switches "Group": b (is ?, expected On)']);
});
