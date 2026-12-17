'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { makeSyncGroup } = require('./support');

/**
 * Builds a group whose status lines are rendered and whose devices take the value written to them.
 * @param {{ virtual: boolean, state: Object<string, boolean>, failWrites?: string[] }} options
 * @returns {Promise<object>} The group from makeSyncGroup.
 */
async function makeGroupWithStatus({ virtual, state, failWrites = [] }) {
  const ids = Object.keys(state);
  const group = await makeSyncGroup({
    virtual,
    state,
    failWrites,
    capabilities: ids.map((_, i) => `subdevice_switch.${i + 1}`),
  });
  group.device.hasCapability = cap => group.capList.includes(cap);
  for (const [id, { device }] of group.device._listeners) {
    const write = device.setCapabilityValue;
    device.setCapabilityValue = async ({ value }) => {
      await write({ value });
      state[id] = value;
    };
  }
  return group;
}

/**
 * Turns the group switch as Homey does: the listener runs first, the value is stored after it resolves.
 * @param {object} group The group from makeGroupWithStatus.
 * @param {boolean} value The value the user picked on the group card.
 * @returns {Promise<void>}
 */
async function toggleFromCard(group, value) {
  await group.device._onOwnOnOff(value);
  group.caps.onoff = value;
}

for (const value of [false, true]) {
  test(`turning the group ${value ? 'ON' : 'OFF'} from its card leaves no ⚠ on devices that followed`, async () => {
    const state = { a: !value, b: !value };
    const group = await makeGroupWithStatus({ virtual: !value, state });

    await toggleFromCard(group, value);

    const expected = value ? 'sync.on' : 'sync.off';
    assert.strictEqual(group.caps['subdevice_switch.1'], expected);
    assert.strictEqual(group.caps['subdevice_switch.2'], expected);
  });
}

test('a device that did not follow the group keeps its ⚠', async () => {
  const state = { a: true, b: true };
  const group = await makeGroupWithStatus({ virtual: true, state, failWrites: ['b'] });

  await toggleFromCard(group, false);

  assert.strictEqual(group.caps['subdevice_switch.1'], 'sync.off');
  assert.strictEqual(group.caps['subdevice_switch.2'], 'sync.on ⚠');
});
