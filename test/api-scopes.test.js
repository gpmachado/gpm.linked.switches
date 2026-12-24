'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { managers } = require('homey-api/assets/specifications/HomeyAPIV3Local.json');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

// From Homey 13.7.1 on, a call outside the manifest's apiScopes is refused, and a scope added in a
// later version stops that version from installing by itself. So they must match the calls exactly.
test('apiScopes in the manifest are exactly the scopes of the Homey API calls the app makes', () => {
  const source = [
    'app.js',
    'lib/LinkedGroupDevice.js',
    'drivers/switch-sync/device.js',
    'drivers/switch-master/device.js',
  ].map(read).join('\n');

  const calls = [...source.matchAll(/\bapi\.([a-z]+)\.([A-Za-z]+)\(/g)].map(([, manager, operation]) => [manager, operation]);
  assert.ok(calls.length >= 5);
  // The SDK's own setCapabilityValue takes (id, value); the one with an object is the Homey API's.
  if (/\.setCapabilityValue\(\{/.test(source)) calls.push(['devices', 'setCapabilityValue']);

  const needed = new Set(calls.flatMap(([manager, operation]) => {
    const found = managers[`Manager${manager[0].toUpperCase()}${manager.slice(1)}`]?.operations[operation];
    assert.ok(found, `api.${manager}.${operation} is not in the Homey API`);
    return found.scopes;
  }));

  for (const file of ['app.json', '.homeycompose/app.json']) {
    assert.deepStrictEqual([...(JSON.parse(read(file)).apiScopes || [])].sort(), [...needed].sort(), file);
  }
});
