# TODO - gpm.linked.switches

Updated: 2026-11-15

---

## ✅ Completed

### Switch Master driver

- Added the `switch-master` driver.
- Implemented master + slave synchronization.
- Added unanimity handling so the master follows the slaves when all slaves match.
- Added a dedicated `show_master_status` app setting.
- Kept `SwitchMaster` status view optional and off by default.

### Linked Switch driver

- Split the status capability into `subdevice_switch`.
- Kept the group sync behavior for `switch-sync`.
- Added the `show_device_status` app setting for Linked Switch cards.

### Documentation and packaging

- Updated `README.md`.
- Updated `README.txt`.
- Added `.homeychangelog.json` for version `1.1.0`.
- Bumped the app version to `1.1.0`.

---

## ⚠️ Medium Priority

### Copy only errors from the settings page

The copy button currently exports everything. Add an option to copy only entries with `hasError: true`.

File: `settings/index.html`

### Remove the `linked_button` capability (release after 1.1.7)

1.1.7 removed the per-device buttons from Linked Switch cards. Groups paired before it clean themselves up on start, so the capability definition and the clean-up line were kept for that one release. In the next release, once every group has run 1.1.7:

- delete `.homeycompose/capabilities/linked_button.json` (and regenerate `app.json`)
- remove the `isOldButton` clean-up line in `_syncSubCapabilities` (`drivers/switch-sync/device.js`)
- update the migration test in `test/health-check.test.js` (it checks that old buttons are removed)

---

## 🟡 Low Priority

### Inverse switch driver

Consider a third driver for two switches in inverse mode:

- limited to 2 devices
- when one turns on, the other turns off
- when one turns off, the other turns on, if that matches the real use case
- useful for mutually exclusive states

Before implementing:

- define the final driver name
- choose a dedicated icon
- decide whether the behavior should always be bidirectional or if it needs a master

### Remove obsolete capability definitions

`linked_button` (Linked Switch per-device buttons, removed in 1.1.7), `linked_switch` (old Linked Switch status line) and `master_switch` (old Switch Master control) are no longer added to any device. Their definitions stay in `.homeycompose/capabilities/` only so the cleanup in `_syncSubCapabilities` (both drivers) can still remove them from groups created by older versions.

Remove them once every install has run 1.1.7 or later for a while:

- delete `linked_button.json`, `linked_switch.json` and `master_switch.json` from `.homeycompose/capabilities/`
- drop their `startsWith(...)` checks in `drivers/switch-sync/device.js` and `drivers/switch-master/device.js`
- run `homey app validate --level publish`

---

## ❌ Discarded

- **`light`/`socket` class for the group ("Plugged In → Light")** - the switch tied to the lamp already appears as a light in Homey; if the virtual group also became a light, the zone counter would double. The group is a control, not a light, so `class: other` is correct
- **Majority vote** - last-write-wins is more predictable for home automation
- **Priority/master device** - adds complexity without solving the real problem
- **`_setDeviceSilently` as a new concept** - `_setDeviceValue` already has suppress, so it is the same thing
- **`_isResyncing` flag** - redundant with the existing `_suppress`
- **`pending/late/failed` state machine** - thresholds conflict with the verify timer; discarded until there is a real use case
- **Additional flow cards** (`desync_failed`, `auto_heal_executed`) - the implemented cards already cover the real cases
- **Aggregated stats** (`avg`, `p95`) - no dashboard consumes them, so they have no practical value
- **Log compaction** - the 200-entry ring buffer already limits size adequately
