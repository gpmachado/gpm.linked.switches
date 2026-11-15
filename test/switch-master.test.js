'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { makeDevice, requireWithHomey, wait } = require('./support');

const SwitchMasterDevice = requireWithHomey('../drivers/switch-master/device');

// A Switch Master over fake slaves. `slaves` maps id -> { available, value, delay, fail }:
// `delay(call)` may return a promise to make that device's n-th write slow, and `fail(call)`
// returning true makes it fail. `masterConfig` (same shape) adds a physical master `m`.
// `sent` records every write in the order it was dispatched.
function makeMaster(slaves, masterConfig) {
  const master = new SwitchMasterDevice();
  const { device: base } = makeDevice();
  const sent = [];
  const calls = {};

  Object.assign(master, {
    homey: { ...base.homey, settings: { get() {} }, app: { ...base.homey.app, _isSettingEnabled: (v, d) => d } },
    getStoreValue: key => (key === 'deviceIds' ? Object.keys(slaves) : undefined),
    hasCapability: () => false,
    getCapabilityValue: () => null,
    setCapabilityValue: async () => {},
    error: () => {},
  });
  master._initGroupState();
  master._slaves = new Map();
  master._deviceNames = new Map();
  master._pendingErrorReports = new Map();
  master._missedWrites = new Map();
  master._activeWriteFailures = new Map();

  const fake = (id, config) => {
    const onoffInstance = { value: config.value === undefined ? null : config.value };
    return {
      deviceId: id,
      onoffInstance,
      device: {
        name: id,
        available: config.available !== false,
        setCapabilityValue: async ({ value }) => {
          calls[id] = (calls[id] || 0) + 1;
          sent.push([id, value]);
          if (config.delay) await config.delay(calls[id]);
          if (config.fail && config.fail(calls[id])) throw new Error('timeout');
          onoffInstance.value = value;
        },
      },
    };
  };
  for (const [id, config] of Object.entries(slaves)) master._slaves.set(id, fake(id, config));
  if (masterConfig) master._master = fake('m', masterConfig);
  return { master, sent };
}

const lastValues = sent => Object.fromEntries(sent);

test('two quick toggles with a slow slave still end with every slave on the last value', async () => {
  const { master, sent } = makeMaster({
    s0: {},
    s1: { delay: call => (call === 1 ? wait(300) : undefined) },
    s2: {},
    s3: {},
  });

  const first = master._setAllSlaves(true, 'virtual master');
  await wait(50);
  const second = master._setAllSlaves(false, 'virtual master');
  await Promise.all([first, second]);

  assert.deepStrictEqual(lastValues(sent), { s0: false, s1: false, s2: false, s3: false });
});

test('a slave that was unavailable gets the command it missed once it is back', async () => {
  const { master, sent } = makeMaster({ s0: {}, s1: { available: false, value: true }, s2: {} });

  await master._setAllSlaves(false, 'virtual master');
  assert.deepStrictEqual(sent.map(([id]) => id), ['s0', 's2'], 'nothing is sent to the unavailable slave');

  master._slaves.get('s1').device.available = true;
  await master._flushMissedWrites();

  assert.deepStrictEqual(sent[sent.length - 1], ['s1', false]);
  assert.strictEqual(master._missedWrites.size, 0);
});

test('a missed command is not sent when the slave already has that value', async () => {
  const { master, sent } = makeMaster({ s0: {}, s1: { available: false, value: false } });

  await master._setAllSlaves(false, 'virtual master');
  master._slaves.get('s1').device.available = true;
  await master._flushMissedWrites();

  assert.deepStrictEqual(sent.map(([id]) => id), ['s0']);
});

test('a missed command is dropped after an hour', async () => {
  const { master, sent } = makeMaster({ s0: {}, s1: { available: false, value: true } });

  await master._setAllSlaves(false, 'virtual master');
  master._missedWrites.get('s1').timestamp -= 61 * 60 * 1000;
  master._slaves.get('s1').device.available = true;
  await master._flushMissedWrites();

  assert.deepStrictEqual(sent.map(([id]) => id), ['s0']);
  assert.strictEqual(master._missedWrites.size, 0);
});

test('a newer command replaces a missed one', async () => {
  const { master, sent } = makeMaster({ s0: {}, s1: { available: false, value: true } });

  await master._setAllSlaves(false, 'virtual master'); // s1 misses OFF
  master._slaves.get('s1').device.available = true;
  await master._setAllSlaves(true, 'virtual master'); // s1 is back and gets ON
  await master._flushMissedWrites();

  assert.deepStrictEqual(lastValues(sent), { s0: true, s1: true });
  assert.strictEqual(master._missedWrites.size, 0);
});

test('a slave that times out does not delay the others', async () => {
  let s0Done = false;
  let s1StartedWhileS0Pending = null;
  const { master, sent } = makeMaster({
    s0: { delay: async () => { await wait(300); s0Done = true; } },
    s1: { delay: () => { s1StartedWhileS0Pending = !s0Done; } },
  });

  await master._setAllSlaves(true, 'virtual master');

  assert.strictEqual(s1StartedWhileS0Pending, true);
  assert.strictEqual(s0Done, true);
  assert.strictEqual(sent.length, 2);
});

test('a master that was unavailable gets the group command when it is back, and the slaves are left alone', async () => {
  const { master, sent } = makeMaster({ s0: { value: false }, s1: { value: false } }, { available: false, value: false });

  await master._onVirtualMasterChanged(true);
  assert.deepStrictEqual(sent, [['s0', true], ['s1', true]], 'nothing is sent to the unavailable master');

  // s1 is switched off by hand while the master is still away
  master._slaves.get('s1').onoffInstance.value = false;
  sent.length = 0;

  // The master comes back on its power-on state (OFF)
  master._master.device.available = true;
  await master._onPhysicalMasterChanged(false);

  assert.deepStrictEqual(sent, [['m', true]], 'the master gets the command it missed; no slave is touched');
});

test('a master that comes back already on the command it missed does not resend it to the slaves', async () => {
  const { master, sent } = makeMaster({ s0: { value: false }, s1: { value: false } }, { available: false, value: false });

  await master._onVirtualMasterChanged(true);
  master._slaves.get('s1').onoffInstance.value = false; // switched off by hand meanwhile
  sent.length = 0;

  master._master.device.available = true;
  master._master.onoffInstance.value = true;
  await master._onPhysicalMasterChanged(true);

  assert.deepStrictEqual(sent, []);
});

test('a failed slave write is sent again by the next health check', async () => {
  const { master, sent } = makeMaster({ s0: { value: false }, s1: { value: false, fail: call => call === 1 } });

  await master._setAllSlaves(true, 'virtual master');
  assert.strictEqual(master._slaves.get('s1').onoffInstance.value, false);

  await master._flushMissedWrites();

  assert.deepStrictEqual(sent[sent.length - 1], ['s1', true]);
  assert.strictEqual(master._slaves.get('s1').onoffInstance.value, true);
  assert.strictEqual(master._missedWrites.size, 0);
});

test('a failed slave write is not retried once the slave is switched by hand', async () => {
  const { master, sent } = makeMaster({ s0: { value: false }, s1: { value: false, fail: call => call === 1 } });

  await master._setAllSlaves(true, 'virtual master');
  await master._onSlaveChanged('s1', 's1', false); // someone switches it by hand
  sent.length = 0;
  await master._flushMissedWrites();

  assert.deepStrictEqual(sent, []);
});

test('a newer command cancels the delayed error report of the one it replaces', async () => {
  const { master } = makeMaster({ s0: { value: false, fail: call => call === 1 }, s1: { value: false } });

  await master._setAllSlaves(true, 'virtual master');
  assert.ok(master._pendingErrorReports.has('s0'));

  await master._setAllSlaves(false, 'virtual master');
  assert.ok(!master._pendingErrorReports.has('s0'));
});

test('two quick toggles reach the master in order even when its first write is slow', async () => {
  const { master, sent } = makeMaster(
    { s0: { value: false }, s1: { value: false } },
    { value: false, delay: call => (call === 1 ? wait(200) : undefined) },
  );

  const first = master._onVirtualMasterChanged(true);
  await wait(20);
  const second = master._onVirtualMasterChanged(false);
  await Promise.all([first, second]);

  assert.deepStrictEqual(sent.filter(([id]) => id === 'm'), [['m', true], ['m', false]]);
  assert.deepStrictEqual(lastValues(sent), { m: false, s0: false, s1: false });
});

test('the master follows when every available slave agrees; an unavailable one does not count', async () => {
  const { master, sent } = makeMaster(
    { s0: { value: false }, s1: { value: true, available: false }, s2: { value: false } },
    { value: true },
  );

  await master._syncMasterFromUnanimity();

  assert.deepStrictEqual(sent, [['m', false]]);
});

test('the master does not follow while the slaves disagree', async () => {
  const { master, sent } = makeMaster({ s0: { value: false }, s1: { value: true }, s2: { value: false } }, { value: true });

  await master._syncMasterFromUnanimity();

  assert.deepStrictEqual(sent, []);
});

test('a write that keeps failing is logged once, and its recovery once', async () => {
  const { master } = makeMaster({ s0: { value: false }, s1: { value: false } });
  const reports = [];
  master.homey.app.addSyncReport = report => reports.push(report);

  master._reportWriteError('slave', 's1', 's1', true, 'timeout');
  master._reportWriteError('slave', 's1', 's1', true, 'timeout'); // the retry failed too
  assert.strictEqual(reports.length, 1);
  assert.strictEqual(reports[0].hasError, true);

  await master._writeSlave(master._slaves.get('s1'), 's1', true, 'missed command');
  assert.strictEqual(reports.length, 2);
  assert.deepStrictEqual(
    { recovered: reports[1].devices[0].recovered, repeatCount: reports[1].devices[0].repeatCount, hasError: reports[1].hasError },
    { recovered: true, repeatCount: 1, hasError: false },
  );
});

test('the button of an unavailable slave is not lost: it is sent once the slave is back', async () => {
  const { master, sent } = makeMaster({ s0: { value: false }, s1: { value: false, available: false } });

  await master._setOneSlave('s1', true, 'master button');
  assert.deepStrictEqual(sent, []);

  master._slaves.get('s1').device.available = true;
  await master._flushMissedWrites();

  assert.deepStrictEqual(sent, [['s1', true]]);
});

test('the master follows the slaves only after a queued group command has finished', async () => {
  const { master, sent } = makeMaster(
    { s0: { value: false }, s1: { value: false } },
    { value: false, delay: call => (call === 1 ? wait(200) : undefined) },
  );

  const command = master._onVirtualMasterChanged(true); // slow master write, then the slaves
  await wait(20);
  // A slave report arrives while the command is in flight; the slaves are still OFF here.
  const follow = master._syncMasterFromUnanimity();
  await Promise.all([command, follow]);

  // The agreement is read after the command, when the slaves are ON: the master is never
  // sent back to OFF.
  assert.ok(!sent.some(([id, value]) => id === 'm' && value === false), JSON.stringify(sent));
  assert.strictEqual(lastValues(sent).m, true);
});
