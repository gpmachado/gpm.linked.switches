'use strict';

const LinkedGroupDevice = require('../../lib/LinkedGroupDevice');
const { SLAVE_STAGGER_MS, PENDING_OFFLINE_TTL_MS } = require('../../lib/constants');

// Extra time after suppressMs before verifying device states.
// Covers: Nova retries (~1.5s) + Tuya backoff retries (~2.2s) + Zigbee routing latency (~1s each way)
const VERIFY_DELAY_EXTRA_MS = 5000;

// Discard expected-state entries older than this (stale after user changes things)
const EXPECTED_STATE_TTL_MS = 5 * 60 * 1000;

// Auto-heal does not retry the same device more often than this.
const HEAL_COOLDOWN_MS = 20000;

class SwitchSyncDevice extends LinkedGroupDevice {

  async onInit() {
    this._debug('init', { message: 'device initialized' });

    this._initGroupState();

    // deviceId → { device, onoffInstance }
    this._listeners   = new Map();
    this._deviceNames = new Map();

    // Health monitor: deviceId → { value, timestamp, verified, syncedAt?, offline? }.
    // An entry with `offline: true` is a command waiting for the device to come back.
    this._expectedStates = new Map();

    // Devices out of step with the group, one record each, from the post-command check or
    // the health check: deviceId → { expected, actual, startedAt, repeatCount, checked,
    // lastHealAt, notified }. A device is logged once when it goes out of step and once when
    // it recovers; it is notified once, and only if the heal did not fix it.
    this._activeDesyncs = new Map();

    // Check that follows a heal, to see whether it worked
    this._healCheckTimer = null;

    // Flow trigger fired when a device fails to reach the expected state
    this._desyncTriggerCard = this.homey.flow.getDeviceTriggerCard('group_desynced');

    // Boot sync guard
    this._isBootSync = false;

    // The first subscribe after init aligns devices to the group's saved state;
    // later ones follow _resolveSyncMode.
    this._bootPending = true;

    // Same-tick dedup
    this._lastPropagatedValue = null;

    // Context for the current propagation batch (used by verify to build report)
    this._pendingReportContext = null;

    // Single verify timer (reset on each propagation, fires once after settle)
    this._verifyTimer = null;

    this.registerCapabilityListener('onoff', this._onOwnOnOff.bind(this));

    await this._subscribeToDevices();

    // Boot health check, then a periodic safety net (also triggers on-demand via verify / force-resync)
    this._startHealthMonitor();
  }

  // `align`: also align the devices to the group state (Repair). The health check
  // leaves it off: it must never change devices or the group on its own.
  async reloadConfiguration({ align = false } = {}) {
    this._debug('reloading configuration');
    await this._subscribeToDevices(align);
  }

  // ─── Subscribe ────────────────────────────────────────────────────────────

  async _subscribeToDevices(align = false) {
    return this._enqueue(() => this._subscribeToDevicesNow(align));
  }

  async _subscribeToDevicesNow(align = false) {
    for (const { onoffInstance } of this._listeners.values()) {
      try { onoffInstance.destroy(); } catch (_) {}
    }
    this._listeners.clear();
    const prevNames = new Map(this._deviceNames);
    this._deviceNames.clear();
    this._notAllowed.clear();
    // A command waiting for an offline device survives a re-subscribe; in-flight
    // expectations do not.
    for (const [deviceId, exp] of this._expectedStates) {
      if (!exp.offline) this._expectedStates.delete(deviceId);
    }
    this._lastPropagatedValue = null;
    this._pendingReportContext = null;

    // Read again on every subscribe: Repair can change the Primary.
    this._primaryDeviceId = this.getStoreValue('primaryDeviceId') || null;

    if (this._verifyTimer) {
      this.homey.clearTimeout(this._verifyTimer);
      this._verifyTimer = null;
    }

    let deviceIds = this.getStoreValue('deviceIds') || [];
    const api = await this._api();
    let missingCount = 0;

    // Last-known name per device, kept even after it goes missing — lets Repair
    // show what a dead ID used to be, instead of it just silently vanishing.
    const persistedNames = this.getStoreValue('deviceNames') || {};

    for (const deviceId of deviceIds) {
      try {
        const device = await api.devices.getDevice({ id: deviceId });
        const name = device.name;
        this._deviceNames.set(deviceId, name);
        persistedNames[deviceId] = name;

        const onoffInstance = device.makeCapabilityInstance('onoff', value => {
          this._debouncedCallback(deviceId, value, debouncedValue => {
            this._updateSubCapStatus(deviceId);
            this._onLinkedDeviceChanged(deviceId, name, debouncedValue)
              .catch(err => this.error(`[${this.getName()}] Error handling change from "${name}": ${err.message}`));
          });
        });

        this._listeners.set(deviceId, { device, onoffInstance });
        this._debug(`subscribed "${name}"`);
      } catch (err) {
        this.error(`[${this.getName()}] Could not subscribe "${deviceId}": ${err.message}`);
        if (!this._noteIfNotAllowed(deviceId, err, persistedNames[deviceId])) missingCount++;
      }
    }

    // Auto-remove ghost devices that persistently fail subscription.
    const ghosts = [];
    const now = Date.now();
    for (const deviceId of deviceIds) {
      if (this._notAllowed.has(deviceId)) continue;
      if (!this._listeners.has(deviceId)) {
        if (this._confirmSubscribeFailure(deviceId, now)) ghosts.push(deviceId);
      } else {
        this._subscribeFailures.delete(deviceId);
      }
    }
    for (const deviceId of ghosts) {
      await this._removeGhostDevice(deviceId, prevNames.get(deviceId));
    }
    if (ghosts.length > 0) {
      deviceIds = this.getStoreValue('deviceIds') || [];
      missingCount -= ghosts.length;
    }

    // Prune names for devices no longer part of this group, then persist.
    const keptIds = new Set(deviceIds);
    for (const id of Object.keys(persistedNames)) {
      if (!keptIds.has(id)) delete persistedNames[id];
    }
    await this.setStoreValue('deviceNames', persistedNames).catch(() => {});

    if (missingCount > 0) {
      await this.setUnavailable(this.homey.__('error.missing_devices').replace('{count}', missingCount)).catch(() => {});
    } else if (this._notAllowed.size > 0) {
      await this.setUnavailable(this.homey.__('error.not_allowed_devices').replace('{count}', this._notAllowed.size)).catch(() => {});
    } else if (this._listeners.size < 2) {
      await this.setUnavailable(this.homey.__('error.min_devices')).catch(() => {});
    } else {
      await this.setAvailable().catch(() => {});
    }

    // Unconditional one-line summary — visible in diagnostic reports even with debug off.
    this.log(`[${this.getName()}] Ready: ${this._listeners.size}/${deviceIds.length} device(s) linked${missingCount > 0 ? `, ${missingCount} missing` : ''}${this._notAllowed.size > 0 ? `, ${this._notAllowed.size} not allowed` : ''}`);

    await this._syncSubCapabilities(deviceIds);

    try {
      const namesStr = Array.from(this._deviceNames.values()).join('\n');
      await this.setSettings({ linked_devices_info: namesStr });
    } catch (err) {
      this.error(`Failed to update settings: ${err.message}`);
    }

    const mode = this._resolveSyncMode(align);
    this._debug(`sync mode: ${mode}`);
    if (!mode) return; // plain re-subscribe: listeners re-attached, state untouched

    this._isBootSync = true;
    try {
      if (mode === 'adopt') {
        let isAnyOn = false;
        for (const { onoffInstance } of this._listeners.values()) {
          if (onoffInstance.value === true) { isAnyOn = true; break; }
        }
        const virtualCurrent = this.getCapabilityValue('onoff');
        if (virtualCurrent !== isAnyOn) {
          this._debug(`boot sync -> ${isAnyOn ? 'ON' : 'OFF'}`);
          await this.setCapabilityValue('onoff', isAnyOn).catch(err => this.error(`[${this.getName()}] Boot sync setCapabilityValue error: ${err.message}`));
        }
      }
    } catch (err) {
      this.error(`[${this.getName()}] Boot sync error:`, err);
    } finally {
      this._isBootSync = false;
    }

    // Align diverging devices to the virtual state without waiting for user action
    const targetValue = this.getCapabilityValue('onoff');
    const hasDiverging = [...this._listeners.values()].some(({ onoffInstance }) => onoffInstance.value !== targetValue);
    if (hasDiverging) {
      this._debug(`boot align: propagating ${targetValue ? 'ON' : 'OFF'} to diverging devices`);
      // Already inside the op queue (called from _subscribeToDevices) — run directly,
      // not through _propagate, to avoid enqueueing onto ourselves and deadlocking.
      await this._propagateNow(targetValue, null);
    }
  }

  // What to do with the devices' state once subscribed:
  //  'adopt' — the group takes its devices' state (a just-paired group has no saved state)
  //  'align' — devices that differ are set to the group's saved state (app start, Repair)
  //  null    — a health-check re-subscribe only re-attaches listeners: a failed write leaves a
  //            device out of step, and neither adopting that nor rewriting devices is safe
  _resolveSyncMode(align = false) {
    const isBoot = this._bootPending;
    this._bootPending = false;

    const isNewGroup = this.getStoreValue('pendingInitialSync') === true;
    if (isNewGroup) this.setStoreValue('pendingInitialSync', false).catch(() => {});

    if (isNewGroup || typeof this.getCapabilityValue('onoff') !== 'boolean') return 'adopt';
    return isBoot || align ? 'align' : null;
  }

  async _removeGhostDevice(deviceId, deviceName) {
    const deviceIds = (this.getStoreValue('deviceIds') || []).filter(id => id !== deviceId);
    await this.setStoreValue('deviceIds', deviceIds);
    this._expectedStates.delete(deviceId);
    this._activeDesyncs.delete(deviceId);
    const ghostName = deviceName || this._deviceNames.get(deviceId) || deviceId;
    const remaining = deviceIds.length;
    const degraded = remaining >= 2;
    this.error(`[${this.getName()}] Removed ghost device "${ghostName}" — no longer exists in Homey (${remaining} remaining${degraded ? ', group degraded' : ', group condemned'})`);
    this._addSyncReport({
      value:     null,
      devices:   [{ name: ghostName, synced: false, removed: true }],
      hasError:  true,
      important: true,
      note:      degraded
        ? this.homey.__('sync.device_removed_degraded').replace('{remaining}', remaining)
        : this.homey.__('sync.device_removed_condemned').replace('{remaining}', remaining),
    });
  }

  // ─── Sub-capabilities (device names on card) ──────────────────────────────

  async _syncSubCapabilities(deviceIds) {
    const showStatus = this._shouldShowDeviceStatus();
    const neededStatus = new Set(showStatus ? deviceIds.map((_, i) => `subdevice_switch.${i + 1}`) : []);

    for (const cap of this.getCapabilities()) {
      const isOldOnoff     = cap !== 'onoff' && cap.startsWith('onoff.');
      const isStaleStatus  = (cap.startsWith('subdevice_switch.') || cap.startsWith('linked_switch.')) && !neededStatus.has(cap);
      // Per-device buttons were removed in 1.1.7: in a mirror group they did what the group switch does.
      // TODO: linked_button and linked_switch are obsolete; drop these checks with their definitions (see TODO.md).
      const isOldButton    = cap.startsWith('linked_button.');
      const isOldDevStatus = cap.startsWith('device_status.');
      if (isOldOnoff || isStaleStatus || isOldButton || isOldDevStatus) {
        await this.removeCapability(cap).catch(() => {});
      }
    }

    if (!showStatus) return;

    for (let i = 0; i < deviceIds.length; i++) {
      const capId = `subdevice_switch.${i + 1}`;
      try {
        if (!this.hasCapability(capId)) await this.addCapability(capId);
      } catch (err) {
        this.error(`[${this.getName()}] Could not set up ${capId}: ${err.message}`);
      }
      await this._renderSubCapability(i, deviceIds[i]);
    }
  }

  async _refreshStatusCapabilities() {
    await this._syncSubCapabilities(this.getStoreValue('deviceIds') || []);
  }

  _shouldShowDeviceStatus() {
    return this._isAppToggleOn('show_device_status', true);
  }

  // Render one subdevice_switch.N — either live ON/OFF status (default), with a ⚠
  // marker when diverging from the group state, or just the device name.
  // Controlled by the global app setting `show_device_status`.
  async _renderSubCapability(index, deviceId) {
    const capId = `subdevice_switch.${index + 1}`;
    if (!this.hasCapability(capId)) return;
    const name = this._deviceNames.get(deviceId) || deviceId;
    try {
      if (this._shouldShowDeviceStatus()) {
        await this.setCapabilityOptions(capId, { title: { en: name } });
        await this.setCapabilityValue(capId, this._subCapStatus(deviceId));
      } else {
        // The sensor component always renders a title; keep it visually empty
        // when only the linked device name should be shown.
        await this.setCapabilityOptions(capId, { title: { en: '\u00A0' } });
        await this.setCapabilityValue(capId, name);
      }
    } catch (err) {
      this.error(`[${this.getName()}] Could not render ${capId}: ${err.message}`);
    }
  }

  _subCapStatus(deviceId) {
    const entry = this._listeners.get(deviceId);
    const v = entry ? entry.onoffInstance.value : null;
    if (v === null || v === undefined) return '—';
    const diverges = v !== this.getCapabilityValue('onoff');
    return this.homey.__(v ? 'sync.on' : 'sync.off') + (diverges ? ' ⚠' : '');
  }

  // Lightweight value-only refresh, used on every device state change
  _updateSubCapStatus(deviceId) {
    if (!this._shouldShowDeviceStatus()) return;
    const deviceIds = this.getStoreValue('deviceIds') || [];
    const i = deviceIds.indexOf(deviceId);
    if (i === -1) return;
    const capId = `subdevice_switch.${i + 1}`;
    if (!this.hasCapability(capId)) return;
    const status = this._subCapStatus(deviceId);
    if (this.getCapabilityValue(capId) === status) return;
    this.setCapabilityValue(capId, status).catch(() => {});
  }

  // ─── Auto-heal: retry desynced devices directly (no _propagate) ─────────

  // Queued behind any propagation, so a toggle made meanwhile is never overtaken.
  _autoHeal(desynced) {
    return this._enqueue(() => this._autoHealNow(desynced));
  }

  async _autoHealNow(desynced) {
    const now        = Date.now();
    const suppressMs = this._suppressMs();
    // Read now, not when the desync was found: a toggle may have changed the group since.
    const expected   = this.getCapabilityValue('onoff');
    let healed = false;

    for (const { deviceId, name } of desynced) {
      // Skip if a propagation is still in flight for this device
      const exp = this._expectedStates.get(deviceId);
      if (exp && !exp.verified) {
        this._debug(`auto-heal skipped "${name}" — propagation in flight`);
        continue;
      }

      // Cooldown: don't retry the same device too often
      const info = this._activeDesyncs.get(deviceId);
      if (info && info.lastHealAt && now - info.lastHealAt < HEAL_COOLDOWN_MS) {
        this._debug(`auto-heal skipped "${name}" — cooldown`);
        continue;
      }

      const entry = this._listeners.get(deviceId);
      if (!entry || !entry.device.available) continue;
      if (entry.onoffInstance.value === expected) continue;

      if (info) info.lastHealAt = now;
      healed = true;
      this._debug(`auto-heal: "${name}" -> ${expected ? 'ON' : 'OFF'}`);
      await this._setDeviceValue(entry.device, deviceId, expected, suppressMs);
    }

    // Check again once the device had time to answer: a device the heal did not fix is
    // notified then.
    if (healed) {
      if (this._healCheckTimer) this.homey.clearTimeout(this._healCheckTimer);
      this._healCheckTimer = this.homey.setTimeout(() => {
        this._healCheckTimer = null;
        this._verifyGroupHealth().catch(err => this.error(`[${this.getName()}] Health check error: ${err.message}`));
      }, this._healSettleMs() + 500);
    }
  }

  // Time a device gets to reach the commanded state before it counts as not reached.
  _healSettleMs() {
    return this._suppressMs() + VERIFY_DELAY_EXTRA_MS;
  }

  // ─── Desync records ──────────────────────────────────────────────────────

  // Records a device found out of step. `checked`: found by the health check (else by the
  // post-command check). Returns the record and whether it is new.
  _openDesync(d, now, checked) {
    const info = this._activeDesyncs.get(d.deviceId);
    if (info) {
      info.actual = d.actual;
      return { info, isNew: false };
    }
    const created = { expected: d.expected, actual: d.actual, startedAt: now, repeatCount: 0, checked, lastHealAt: 0, notified: false };
    this._activeDesyncs.set(d.deviceId, created);
    return { info: created, isNew: true };
  }

  // A device confirmed the group state: close its record and log the recovery once.
  _markSynced(deviceId) {
    const info = this._activeDesyncs.get(deviceId);
    if (!info) return;
    this._activeDesyncs.delete(deviceId);
    const name = this._deviceNames.get(deviceId) || deviceId;
    this._debug(`"${name}" back in sync`);
    this._addSyncReport({
      value:     this.getCapabilityValue('onoff'),
      devices:   [{ name, synced: true, recovered: true, durationMs: Date.now() - info.startedAt, repeatCount: info.repeatCount }],
      hasError:  false,
      important: true, // keep in the log even in errors-only mode — it closes a prior failure
    });
  }

  // ─── Incoming: linked device changed (physical or remote) ─────────────────

  async _onLinkedDeviceChanged(sourceId, sourceName, value) {

    // Device was offline during propagation and just reconnected
    const pendingEntry = this._expectedStates.get(sourceId);
    if (pendingEntry && pendingEntry.offline) {
      const pendingValue = pendingEntry.value;
      if (pendingValue === value) {
        this._debug(`"${sourceName}" back online already in sync (${value})`);
        this._expectedStates.delete(sourceId);
      } else {
        this._debug(`"${sourceName}" back online, syncing to ${pendingValue}`);
        this._expectedStates.delete(sourceId);
        const entry = this._listeners.get(sourceId);
        if (entry) {
          const suppressMs = this._suppressMs();
          await this._setDeviceValue(entry.device, sourceId, pendingValue, suppressMs);
        }
        return;
      }
    }

    // Echo suppression — callback caused by our own command
    if (this._isSuppressed(sourceId, value)) {
      this._debug(`echo suppressed from "${sourceName}" (${value})`);

      // Echo IS the confirmation — mark expected state as verified and record timing
      const exp = this._expectedStates.get(sourceId);
      if (exp && exp.value === value) {
        exp.verified = true;
        exp.syncedAt = Date.now() - exp.timestamp;
        this._markSynced(sourceId);
      }
      return;
    }

    this._debug(`"${sourceName}" -> ${value ? 'ON' : 'OFF'}`);

    // Mark as verified if it matches expected (late confirmation after suppress window)
    const exp = this._expectedStates.get(sourceId);
    if (exp && exp.value === value) {
      exp.verified = true;
      exp.syncedAt = Date.now() - exp.timestamp;
      this._markSynced(sourceId);
    }

    const current = this.getCapabilityValue('onoff');
    if (current !== value) await this.setCapabilityValue('onoff', value).catch(err => this.error(`[${this.getName()}] setCapabilityValue error: ${err.message}`));

    await this._propagate(value, sourceId);
  }

  // ─── Incoming: virtual device toggled via UI / Flow ───────────────────────

  async _onOwnOnOff(value) {
    if (this._isBootSync) return;

    this._debug(`binding set to ${value ? 'ON' : 'OFF'} via UI/Flow`);
    // Homey stores the new value only after this listener resolves; store it now so the
    // status lines rendered during propagation compare against it, not the old one.
    await this.setCapabilityValue('onoff', value).catch(err => this.error(`[${this.getName()}] setCapabilityValue error: ${err.message}`));
    await this._propagate(value, null);
  }

  // ─── Propagate to all linked devices ─────────────────────────────────────

  async _propagate(value, sourceId) {
    // Same-tick dedup: drop if identical value already in flight this tick
    if (this._lastPropagatedValue === value) {
      this._debug('propagate skipped', { value, reason: 'duplicate' });
      return;
    }
    this._lastPropagatedValue = value;
    setImmediate(() => { this._lastPropagatedValue = null; });

    // Queued: a second propagate (e.g. a rapid second toggle) waits for this one
    // to fully finish before reading/mutating shared state — no interleaving.
    return this._enqueue(() => this._propagateNow(value, sourceId));
  }

  async _propagateNow(value, sourceId) {
    // Store context for the verify report
    const triggerName = sourceId
      ? (this._deviceNames.get(sourceId) || sourceId)
      : this.homey.__('sync.virtual_switch');
    this._pendingReportContext = { trigger: triggerName, value };

    const deviceIds  = this.getStoreValue('deviceIds') || [];
    const primaryId  = this._primaryDeviceId;
    const suppressMs = this._suppressMs();

    // Order: primary first (if set and not the source), then the rest.
    const orderedIds = [...deviceIds];
    if (primaryId && primaryId !== sourceId) {
      const idx = orderedIds.indexOf(primaryId);
      if (idx > 0) {
        orderedIds.splice(idx, 1);
        orderedIds.unshift(primaryId);
      }
    }

    this._debug('propagate', { value, sourceId, primaryId, count: orderedIds.length });

    let index = 0;
    const writes = [];
    for (const deviceId of orderedIds) {
      if (deviceId === sourceId) continue;

      const entry = this._listeners.get(deviceId);
      if (!entry) continue;

      const { device, onoffInstance } = entry;

      if (onoffInstance.value === value) {
        this._debug('skip already', { device: device.name, value });
        this._expectedStates.set(deviceId, { value, timestamp: Date.now(), verified: true, syncedAt: 0 });
        continue;
      }

      if (!device.available) {
        this._debug('offline queued', { device: device.name, value });
        this._expectedStates.set(deviceId, { value, timestamp: Date.now(), verified: false, offline: true });
        continue;
      }

      // Stagger non-primary devices to avoid Zigbee congestion.
      const staggerMs = (deviceId === primaryId || index === 0) ? 0 : SLAVE_STAGGER_MS;
      index++;
      if (staggerMs > 0) {
        this._debug('stagger wait', { device: device.name, staggerMs });
        await new Promise(resolve => this.homey.setTimeout(resolve, staggerMs));
      }

      // Register expectation — echo callback will mark verified + set syncedAt
      this._expectedStates.set(deviceId, { value, timestamp: Date.now(), verified: false });

      // The Primary goes out first and alone. The rest are started staggered and awaited
      // together, so one device that times out (10 s) does not hold back the ones after it.
      const write = this._setDeviceValue(device, deviceId, value, suppressMs).then(result => {
        if (result.ok) return;
        const exp = this._expectedStates.get(deviceId);
        if (exp) exp.errorMessage = result.errorMessage;
      });
      if (deviceId === primaryId) await write;
      else writes.push(write);
    }
    await Promise.all(writes);

    // Group state changed — refresh the ⚠ markers of devices that didn't echo
    if (this._shouldShowDeviceStatus()) {
      for (const deviceId of deviceIds) this._updateSubCapStatus(deviceId);
    }

    // Schedule a single post-propagation verify, reset if another propagation comes first
    if (this._verifyTimer) this.homey.clearTimeout(this._verifyTimer);
    this._verifyTimer = this.homey.setTimeout(() => {
      this._verifyTimer = null;
      this._verifyRecentPropagation().catch(err =>
        this.error(`[${this.getName()}] Verify error: ${err.message}`)
      );
    }, suppressMs + VERIFY_DELAY_EXTRA_MS);
  }

  // ─── Set a single device value with echo suppression ─────────────────────

  async _setDeviceValue(device, deviceId, value, suppressMs) {
    this._suppressDevice(deviceId, value, suppressMs);

    try {
      this._debug(`write -> ${value ? 'ON' : 'OFF'} to "${device.name}"`);
      await device.setCapabilityValue({ capabilityId: 'onoff', value });
      this._debug(`"${device.name}" write confirmed`);
      return { ok: true };
    } catch (err) {
      this.error(`[${this.getName()}] Failed to set "${device.name}": ${err.message}`);
      return { ok: false, errorMessage: err.message };
    }
  }

  // ─── Post-propagation verify — build sync report ─────────────────────────

  async _verifyRecentPropagation() {
    const now = Date.now();
    const ctx = this._pendingReportContext;

    const report = {
      timestamp:  new Date().toISOString(),
      group:      this.getName(),
      trigger:    ctx ? ctx.trigger : '?',
      value:      ctx ? ctx.value  : null,
      devices:    [],
      hasError:   false,
    };

    const desynced = [];

    for (const [deviceId, exp] of this._expectedStates) {
      // A command waiting for an offline device has its own 1-hour expiry (health check).
      if (exp.offline) continue;

      if (now - exp.timestamp > EXPECTED_STATE_TTL_MS) {
        this._expectedStates.delete(deviceId);
        continue;
      }

      const entry = this._listeners.get(deviceId);
      if (!entry) continue;

      const { device, onoffInstance } = entry;

      if (exp.verified) {
        report.devices.push({ name: device.name, synced: true, syncMs: exp.syncedAt || 0 });
      } else if (onoffInstance.value === exp.value) {
        // Confirmed by reading state directly (no echo received)
        exp.verified = true;
        exp.syncedAt = now - exp.timestamp;
        this._markSynced(deviceId);
        report.devices.push({ name: device.name, synced: true, syncMs: exp.syncedAt });
      } else {
        const entry = { name: device.name, synced: false, expected: exp.value, actual: onoffInstance.value };
        if (exp.errorMessage) entry.errorMessage = exp.errorMessage;
        report.devices.push(entry);
        desynced.push({ deviceId, name: device.name, expected: exp.value, actual: onoffInstance.value });
        report.hasError = true;
      }
    }

    if (report.devices.length > 0) {
      this.homey.app.addSyncReport(report);
    }

    if (desynced.length > 0) {
      this.error(`[${this.getName()}] Post-propagation desync: ${desynced.map(d => d.name).join(', ')}`);
      // Already in the report above: the records are opened unlogged.
      for (const d of desynced) this._openDesync(d, now, false);
      await this._notifyDesynced(desynced);
      await this._autoHeal(desynced);
      // On-demand health check — may attempt re-subscription for stale listeners
      this._verifyGroupHealth().catch(err => this.error(`[${this.getName()}] Health check error: ${err.message}`));
    }

    // Remove verified entries so the health check can detect any future drift freely.
    // Unverified entries (still desynced) are also removed — health check will catch them next cycle.
    // Offline entries stay so the device's return can resolve them.
    for (const [deviceId, exp] of this._expectedStates) {
      if (!exp.offline) this._expectedStates.delete(deviceId);
    }
  }

  // ─── Health check (periodic + on-demand) — detect accumulated drift ──────

  async _verifyGroupHealth() {
    // Expire stale pending-offline entries (device removed or unreachable too long)
    const now = Date.now();
    for (const [deviceId, exp] of this._expectedStates) {
      if (exp.offline && now - exp.timestamp > PENDING_OFFLINE_TTL_MS) {
        this._debug(`pending offline expired for "${this._deviceNames.get(deviceId) || deviceId}"`);
        this._expectedStates.delete(deviceId);
      }
    }

    const deviceIds = this.getStoreValue('deviceIds') || [];

    // Defense: if a known group member has no active listener, re-subscribe.
    // This can happen when a device endpoint silently loses its capability instance.
    // Cooldown prevents excessive re-subscriptions on flaky networks.
    const canResubscribe = now - this._lastResubscribeAt > this._resubscribeCooldown;
    const missingListeners = deviceIds.filter(id => !this._listeners.has(id) && !this._notAllowed.has(id));
    if (missingListeners.length > 0 && canResubscribe) {
      this._lastResubscribeAt = now;
      this.error(`[${this.getName()}] Re-subscribing ${missingListeners.length} missing listener(s): ${missingListeners.map(id => this._deviceNames.get(id) || id).join(', ')}`);
      await this.reloadConfiguration();
      return;
    }

    const virtualValue = this.getCapabilityValue('onoff');
    const desynced = [];
    const inSyncIds = new Set();

    for (const [deviceId, { device, onoffInstance }] of this._listeners) {
      if (!device.available) continue;
      // Skip if device hasn't reported state yet (null/undefined → not a desync)
      const deviceValue = onoffInstance.value;
      if (deviceValue === null || deviceValue === undefined) continue;
      // Back without a callback, already on the value it missed: nothing is pending any more.
      const pending = this._expectedStates.get(deviceId);
      if (pending && pending.offline && pending.value === deviceValue) {
        this._expectedStates.delete(deviceId);
      }
      // Skip only if a propagation is still in flight (not yet verified)
      const exp = this._expectedStates.get(deviceId);
      if (exp && !exp.verified) continue;
      if (deviceValue !== virtualValue) {
        desynced.push({ deviceId, name: device.name, expected: virtualValue, actual: deviceValue });
      } else {
        inSyncIds.add(deviceId);
      }
    }

    // Detect recoveries: only a device seen on the group state now. One that is offline,
    // unknown or still being written keeps its record.
    const recovered = [];
    for (const [deviceId, info] of this._activeDesyncs) {
      if (!inSyncIds.has(deviceId)) continue;
      recovered.push({
        name:        this._deviceNames.get(deviceId) || deviceId,
        durationMs:  now - info.startedAt,
        repeatCount: info.repeatCount,
      });
      this._activeDesyncs.delete(deviceId);
    }

    if (recovered.length > 0) {
      this._debug(`health check recovered ${recovered.length} device(s): ${recovered.map(r => r.name).join(', ')}`);
      this._addSyncReport({
        value:     virtualValue,
        devices:   recovered.map(r => ({ name: r.name, synced: true, recovered: true, durationMs: r.durationMs, repeatCount: r.repeatCount })),
        hasError:  false,
        important: true, // keep in the log even in errors-only mode — it closes a prior failure
      });
    }

    if (desynced.length === 0) return;

    // Split current desyncs into new ones and ongoing repeats. A record the post-command
    // check opened is new to the health check (it may re-subscribe) but already logged.
    const newDesyncs = [];
    const unlogged = [];
    for (const d of desynced) {
      const { info, isNew } = this._openDesync(d, now, true);
      if (isNew) {
        newDesyncs.push(d);
        unlogged.push(d);
      } else if (!info.checked) {
        info.checked = true;
        newDesyncs.push(d);
      } else {
        info.repeatCount++;
      }
    }

    // Defense: on-demand re-subscription when a new desync is detected.
    // A silent listener failure often shows up as a desync, so try to heal
    // the subscription before declaring a hardware failure. Cooldown prevents
    // repeated re-subscriptions for a single underlying problem.
    if (newDesyncs.length > 0 && canResubscribe) {
      this._lastResubscribeAt = now;
      this.error(`[${this.getName()}] Re-subscribing due to desync: ${newDesyncs.map(d => d.name).join(', ')}`);
      if (unlogged.length > 0) {
        this._addSyncReport({
          value:     virtualValue,
          devices:   unlogged.map(d => ({ name: d.name, synced: false, expected: d.expected, actual: d.actual })),
          hasError:  true,
          important: true,
          note:      this.homey.__('sync.resubscribe_attempted'),
        });
      }
      await this.reloadConfiguration();
    } else if (unlogged.length > 0) {
      this.error(`[${this.getName()}] Health check: ${unlogged.length} new desync(s) — ${unlogged.map(d => `${d.name}(${d.actual ? 'ON' : 'OFF'})`).join(', ')}`);
      this._addSyncReport({
        value:     virtualValue,
        devices:   unlogged.map(d => ({ name: d.name, synced: false, expected: d.expected, actual: d.actual })),
        hasError:  true,
      });
    }

    // Notification + heal run on the full desync set — they self-dedup (notified flag / cooldown)
    await this._notifyDesynced(desynced);
    await this._autoHeal(desynced);
  }

  // ─── Notify desync — once per device, only when the heal did not fix it ──

  async _notifyDesynced(desynced) {
    const now = Date.now();
    const settleMs = this._healSettleMs();
    const newDesyncs = desynced.filter(d => {
      const info = this._activeDesyncs.get(d.deviceId);
      return info && !info.notified && info.lastHealAt > 0 && now - info.lastHealAt >= settleMs;
    });
    if (newDesyncs.length === 0) return;

    for (const d of newDesyncs) this._activeDesyncs.get(d.deviceId).notified = true;

    // ON/OFF, or '?' when the device has not reported a state
    const label = value => (typeof value === 'boolean' ? (value ? 'ON' : 'OFF') : '?');

    // Fire the Flow trigger regardless of the push-notification setting — separate channels
    for (const d of newDesyncs) {
      this._desyncTriggerCard.trigger(this, {
        device_name:    d.name,
        expected_state: label(d.expected),
        actual_state:   label(d.actual),
      }).catch(err => this.error(`[${this.getName()}] group_desynced trigger error: ${err.message}`));
    }

    if (!this.getSetting('notify_on_desync')) return;

    const state = value => (typeof value === 'boolean' ? this.homey.__(value ? 'sync.on' : 'sync.off') : '?');
    const names = newDesyncs.map(d => this.homey.__('sync.notification_device')
      .replace('{name}', () => d.name)
      .replace('{actual}', () => state(d.actual))
      .replace('{expected}', () => state(d.expected))
    ).join(', ');

    try {
      const excerpt = this.homey.__('sync.notification_excerpt')
        .replace('{group}', () => this.getName())
        .replace('{devices}', () => names);
      await this.homey.notifications.createNotification({ excerpt });
    } catch (err) {
      this.error(`[${this.getName()}] Could not send notification: ${err.message}`);
    }
  }

  // ─── Public API (used by Flow conditions and actions) ─────────────────────

  isGroupSynced() {
    if (this._activeDesyncs.size > 0) return false;
    for (const exp of this._expectedStates.values()) {
      if (exp.offline) return false;
    }
    return true;
  }

  async forceResync() {
    // Skip if a propagation is already in flight
    for (const exp of this._expectedStates.values()) {
      if (!exp.offline && !exp.verified) return;
    }
    const value = this.getCapabilityValue('onoff');
    this._debug(`flow force resync -> ${value ? 'ON' : 'OFF'}`);
    await this._propagate(value, null);
  }

  // ─── Cleanup ──────────────────────────────────────────────────────────────

  async onDeleted() {
    this._debug('deleted — cleaning up');

    this._disposeGroupState();
    if (this._verifyTimer) this.homey.clearTimeout(this._verifyTimer);
    if (this._healCheckTimer) this.homey.clearTimeout(this._healCheckTimer);

    for (const { onoffInstance } of this._listeners.values()) {
      try { onoffInstance.destroy(); } catch (_) {}
    }
    this._listeners.clear();

    this._expectedStates.clear();
    this._activeDesyncs.clear();
  }

}

module.exports = SwitchSyncDevice;
