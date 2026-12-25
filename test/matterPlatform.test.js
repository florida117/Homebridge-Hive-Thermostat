const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { Buffer } = require('node:buffer');

const matterModule = require('../dist/matterPlatform');
const { HiveMatterPlatform } = matterModule;
const h = require('./helpers');

const HEATING = 'hive-matter-heating-zone-1';
const HOT_WATER = 'hive-matter-hotwater-hw-1';
const PLUG = 'hive-matter-plug-plug-1';
const LIGHT = 'hive-matter-light-light-1';
const SystemMode = { Off: 0, Auto: 1, Heat: 4 };

const { VERIFY_DEADLINE_MS } = matterModule;
beforeEach(() => {
  matterModule.VERIFY_DEADLINE_MS = 300;
});
after(() => {
  matterModule.VERIFY_DEADLINE_MS = VERIFY_DEADLINE_MS;
});

/**
 * A registered Matter platform that has seen two identical polls — the
 * steady state every bug below starts from.
 */
async function setup({
  regime,
  rejects,
  zones = [h.zone()],
  hotWater = [h.hotWater()],
  cached = [],
  restored = cached,
} = {}) {
  const fake = h.createMatter({ regime, rejects });
  const log = h.createLog();
  const { sent, zones: commanded, commands } = h.recordCommands();
  const platform = new HiveMatterPlatform(
    { isMatterEnabled: () => true, matter: fake.matter },
    log,
    commands,
    30,
  );
  for (const accessory of restored) {
    fake.restore(accessory);
  }
  for (const accessory of cached) {
    platform.configureAccessory(accessory);
  }
  await platform.register({ zones, hotWater });
  for (let poll = 0; poll < 2; poll++) {
    for (const z of zones) {
      await platform.updateHeating(z);
    }
    for (const hw of hotWater) {
      await platform.updateHotWater(hw);
    }
    await h.settle();
  }
  sent.length = 0;
  return { fake, log, sent, commanded, platform };
}

/** An accessory as Homebridge restores it from its cache, state and all. */
function cachedAccessory(uuid, kind) {
  return {
    UUID: uuid,
    displayName: uuid,
    context: { hiveId: uuid, kind },
    clusters: kind === 'heating'
      ? { thermostat: { occupiedHeatingSetpoint: 2000, systemMode: SystemMode.Auto } }
      : { onOff: { onOff: false } },
  };
}

// ---- Echo suppression -------------------------------------------------------

test('a setpoint changed and changed back within one poll reaches Hive both times', async () => {
  const { fake, sent } = await setup();

  await fake.controllerWrite(HEATING, { occupiedHeatingSetpoint: 2100 });
  await fake.controllerWrite(HEATING, { occupiedHeatingSetpoint: 2000 });

  assert.deepEqual(sent, [
    ['setHeatingTarget', 'zone-1', 21, 'SCHEDULE'],
    ['setHeatingTarget', 'zone-1', 20, 'SCHEDULE'],
  ]);
});

test('a mode changed and changed back within one poll reaches Hive both times', async () => {
  const { fake, sent } = await setup();

  await fake.controllerWrite(HEATING, { systemMode: SystemMode.Heat });
  await fake.controllerWrite(HEATING, { systemMode: SystemMode.Auto });

  assert.deepEqual(sent, [
    ['setHeatingMode', 'zone-1', 'MANUAL'],
    ['setHeatingMode', 'zone-1', 'SCHEDULE'],
  ]);
});

test('values a poll pushes are not sent back to Hive as commands', async () => {
  const { fake, platform, sent } = await setup();

  // The Hive schedule moves the target, then someone switches to manual in
  // the Hive app: both arrive by poll, and neither is a Matter request.
  await platform.updateHeating(h.zone({ targetTemperature: 18 }));
  await h.settle();
  await platform.updateHeating(h.zone({ targetTemperature: 18, mode: 'MANUAL' }));
  await h.settle();

  assert.deepEqual(sent, []);
  assert.equal(fake.state(HEATING).occupiedHeatingSetpoint, 1800);
  assert.equal(fake.state(HEATING).systemMode, SystemMode.Heat);
});

test('a poll arriving after a controller change is still recognised as an echo', async () => {
  const { fake, platform, sent } = await setup();

  await fake.controllerWrite(HEATING, { occupiedHeatingSetpoint: 2200 });
  // Hive took the command; the confirming poll writes 22 (a no-op) and then a
  // schedule change moves it on to 19.
  await platform.updateHeating(h.zone({ targetTemperature: 22 }));
  await h.settle();
  await platform.updateHeating(h.zone({ targetTemperature: 19 }));
  await h.settle();

  assert.deepEqual(sent, [['setHeatingTarget', 'zone-1', 22, 'SCHEDULE']]);
  assert.equal(fake.state(HEATING).occupiedHeatingSetpoint, 1900);
});

test('a cooling write is absorbed and both setpoints restored, without touching Hive', async () => {
  const { fake, sent } = await setup();

  // matter.js reconciles the pair inside the controller's transaction, so the
  // cooling write drags the heating setpoint down with it.
  await fake.controllerWrite(HEATING, {
    occupiedCoolingSetpoint: 1800,
    occupiedHeatingSetpoint: 1800,
  });
  await h.settle();

  assert.deepEqual(sent, []);
  assert.equal(fake.state(HEATING).occupiedCoolingSetpoint, 3200);
  assert.equal(fake.state(HEATING).occupiedHeatingSetpoint, 2000);
});

// ---- SetpointRaiseLower -----------------------------------------------------

test('SetpointRaiseLower for both setpoints sends the heating change once', async () => {
  const { fake, sent } = await setup();
  const { setpointRaiseLower } = fake.endpoints.get(HEATING).handlers.thermostat;

  await setpointRaiseLower({ mode: 2, amount: 15 });

  assert.deepEqual(sent, [['setHeatingTarget', 'zone-1', 21.5, 'SCHEDULE']]);
});

test('SetpointRaiseLower clamps to the Hive range', async () => {
  const { fake, sent } = await setup();
  const { setpointRaiseLower } = fake.endpoints.get(HEATING).handlers.thermostat;

  await setpointRaiseLower({ mode: 2, amount: 200 });
  await setpointRaiseLower({ mode: 2, amount: -200 });
  await setpointRaiseLower({ mode: 2, amount: -200 });

  // The second builds on the first, though no poll has confirmed it yet.
  assert.deepEqual(sent.map((c) => c[2]), [32, 12, 5]);
});

test('SetpointRaiseLower for heating leaves the send to the setpoint change it causes', async () => {
  const { fake, sent } = await setup();
  const { setpointRaiseLower } = fake.endpoints.get(HEATING).handlers.thermostat;

  await setpointRaiseLower({ mode: 0, amount: 10 });
  assert.deepEqual(sent, []);

  // ...which matter.js then makes, once the handler has returned.
  await fake.controllerWrite(HEATING, { occupiedHeatingSetpoint: 2100 });
  assert.deepEqual(sent, [['setHeatingTarget', 'zone-1', 21, 'SCHEDULE']]);
});

test('SetpointRaiseLower for cooling sends nothing', async () => {
  const { fake, sent } = await setup();
  const { setpointRaiseLower } = fake.endpoints.get(HEATING).handlers.thermostat;

  await setpointRaiseLower({ mode: 1, amount: 10 });

  assert.deepEqual(sent, []);
});

// ---- Hot water --------------------------------------------------------------

test('cancelling a boost returns hot water to its resting mode', async () => {
  const { fake, platform, sent } = await setup();
  await platform.updateHotWater(h.hotWater({ boosting: true, mode: 'MANUAL' }));
  await h.settle();

  // A toggle on a boosting outlet reaches the plugin as off(): matter.js
  // carries toggles out through on()/off(), so the toggle handler itself does
  // nothing (checked on real endpoints by scripts/verify-matter.mjs).
  const { off, toggle } = fake.endpoints.get(HOT_WATER).handlers.onOff;
  await toggle();
  assert.deepEqual(sent, []);
  await off();

  assert.deepEqual(sent, [['cancelHotWaterBoost', 'hw-1', 'MANUAL']]);
});

// ---- Reachability -----------------------------------------------------------

test('reachability follows Hive, and an outage marks everything unreachable', async () => {
  const { fake, platform } = await setup();
  const reachable = (uuid) => fake.state(uuid, 'bridgedDeviceBasicInformation').reachable;

  await platform.updateHeating(h.zone({ online: false }));
  await h.settle();
  assert.equal(reachable(HEATING), false);
  assert.equal(reachable(HOT_WATER), true);

  await platform.updateHeating(h.zone());
  await h.settle();
  assert.equal(reachable(HEATING), true);

  await platform.markUnreachable();
  await h.settle();
  assert.equal(reachable(HEATING), false);
  assert.equal(reachable(HOT_WATER), false);

  await platform.updateHotWater(h.hotWater());
  await h.settle();
  assert.equal(reachable(HOT_WATER), true);
});

// ---- Registration -----------------------------------------------------------

// A composed thermostat (2.4) cannot be adopted, so the plugin rebuilds it
// itself before verifying; everything else restored is left to Homebridge.
for (const [regime, rebuilt] of [['2.3', []], ['2.4', [HEATING]]]) {
  test(`endpoints Homebridge ${regime} restored are left for it to adopt; only products that left are unregistered`, async () => {
    const gone = 'hive-matter-heating-gone';
    const { fake } = await setup({
      regime,
      cached: [
        cachedAccessory(HEATING, 'heating'),
        cachedAccessory(HOT_WATER, 'hotwater'),
        cachedAccessory(gone, 'heating'),
      ],
    });

    assert.deepEqual(fake.calls.unregistered, [...rebuilt, gone]);
    assert.deepEqual(fake.calls.conflicts, []);
    assert.ok(fake.endpoints.get(HOT_WATER).handlers, 'adopted with the plugin handlers');
    assert.ok(fake.endpoints.get(HEATING).handlers, 'thermostat live with the plugin handlers');
  });
}

test('an adopted endpoint shows live state as soon as it is registered', async () => {
  const fake = h.createMatter({ regime: '2.3' });
  const restored = { ...cachedAccessory(HOT_WATER, 'hotwater'), clusters: { onOff: { onOff: true } } };
  fake.restore(restored);
  const platform = new HiveMatterPlatform(
    { isMatterEnabled: () => true, matter: fake.matter },
    h.createLog(),
    h.recordCommands().commands,
    30,
  );
  platform.configureAccessory(restored);

  // As at startup: the first state arrives before registration.
  await platform.updateHotWater(h.hotWater({ boosting: false }));
  await platform.register({ zones: [], hotWater: [h.hotWater({ boosting: false })] });
  await h.settle();

  assert.equal(fake.state(HOT_WATER, 'onOff').onOff, false);
});

test('cached accessories Homebridge did not restore are cleared before registering', async () => {
  const { fake } = await setup({
    regime: '2.2',
    cached: [cachedAccessory(HEATING, 'heating'), cachedAccessory(HOT_WATER, 'hotwater')],
    restored: [],
  });

  assert.deepEqual(fake.calls.unregistered, [HEATING, HOT_WATER]);
  assert.deepEqual(fake.calls.conflicts, []);
  assert.ok(fake.endpoints.has(HEATING));
  assert.ok(fake.endpoints.has(HOT_WATER));
});

test('a thermostat that does not come online is retried with the other Presets choice, alone', async () => {
  // A Homebridge that hands out a bare thermostat but needs Presets: the
  // derivation picks none, and the retry has to recover.
  const { fake, log } = await setup({
    regime: '2.3',
    rejects: (accessory) =>
      accessory.UUID === HEATING && !accessory.clusters.thermostat.presetTypes,
  });

  assert.deepEqual(fake.calls.registered, [HEATING, HOT_WATER, HEATING]);
  assert.deepEqual(fake.calls.unregistered, [HEATING]);
  assert.ok(fake.endpoints.has(HEATING));
  assert.ok(log.messages('info').some((m) => m.includes('online with Presets=true')));
});

test('a registration Homebridge refuses is retried, without holding up the rest', async () => {
  let refusing = true;
  const fake = h.createMatter({ throws: (accessory) => refusing && accessory.UUID === HEATING });
  const log = h.createLog();
  const platform = new HiveMatterPlatform(
    { isMatterEnabled: () => true, matter: fake.matter },
    log,
    h.recordCommands().commands,
    30,
  );

  await platform.register({ zones: [h.zone()], hotWater: [h.hotWater()] });
  await h.settle();
  assert.equal(fake.endpoints.has(HEATING), false);
  assert.equal(platform.needsRegistration({ zones: [h.zone()], hotWater: [h.hotWater()] }), true);
  assert.ok(log.messages('warn').some((m) => m.includes('could not register Matter accessory "Downstairs"')));
  assert.ok(
    !log.messages('warn').some((m) => m.includes('Presets')),
    'a refusal is not mistaken for a thermostat that failed conformance',
  );

  // Everything else registered and keeps updating meanwhile.
  await platform.updateHotWater(h.hotWater({ boosting: true }));
  await h.settle();
  assert.equal(fake.state(HOT_WATER, 'onOff').onOff, true);

  refusing = false;
  const later = h.zone({ targetTemperature: 21 });
  await platform.updateHeating(later);
  await platform.register({ zones: [later], hotWater: [h.hotWater({ boosting: true })] });
  await h.settle();

  assert.equal(fake.state(HEATING).occupiedHeatingSetpoint, 2100);
  assert.equal(platform.needsRegistration({ zones: [later], hotWater: [h.hotWater()] }), false);
  assert.deepEqual(fake.calls.conflicts, []);
  assert.deepEqual(fake.calls.registered, [HOT_WATER, HEATING]);
});

test('a target outside the range Hive accepts becomes the nearest setpoint Matter allows', async () => {
  const { fake } = await setup({ zones: [h.zone({ mode: 'OFF', targetTemperature: 1 })] });

  assert.equal(fake.state(HEATING).occupiedHeatingSetpoint, 500);
});

// ---- Radiator valves --------------------------------------------------------

test('a radiator valve room is a Matter thermostat whose commands carry its product type', async () => {
  const valve = h.radiatorValve();
  const uuid = 'hive-matter-heating-trv-room-1';
  const { fake, sent, commanded } = await setup({ zones: [h.zone(), valve] });

  assert.equal(fake.endpoints.get(uuid).accessory.model, 'Radiator Valve');
  assert.equal(fake.endpoints.get(HEATING).accessory.model, 'Heating Zone');
  assert.equal(fake.state(uuid).occupiedHeatingSetpoint, 2000);

  await fake.controllerWrite(uuid, { occupiedHeatingSetpoint: 2150 });
  await fake.controllerWrite(uuid, { systemMode: SystemMode.Off });

  assert.deepEqual(sent, [
    ['setHeatingTarget', 'trv-room-1', 21.5, 'SCHEDULE'],
    ['setHeatingMode', 'trv-room-1', 'OFF'],
  ]);
  assert.deepEqual(commanded.map((z) => z.type), ['trvcontrol', 'trvcontrol']);
});

test('one thermostat that is rejected leaves the others running', async () => {
  const bad = h.zone({ id: 'bad', name: 'Attic' });
  for (const regime of ['2.2', '2.3', '2.4']) {
    const { fake, log } = await setup({
      regime,
      zones: [bad, h.zone()],
      rejects: (accessory) => accessory.displayName === 'Attic',
    });

    assert.ok(fake.endpoints.has(HEATING), regime);
    assert.ok(!fake.calls.unregistered.includes(HEATING), `${regime}: the healthy one is left alone`);
    assert.ok(log.messages('error').some((m) => m.includes('"Attic"') && !m.includes('Downstairs')));
    // Where the plugin composes the features there is nothing else to try.
    assert.equal(fake.calls.registered.filter((uuid) => uuid.endsWith('bad')).length, regime === '2.4' ? 1 : 2);
  }
});

test('names are cut to the 32 bytes Matter allows', async () => {
  const { matterName } = matterModule;
  assert.equal(matterName('Downstairs'), 'Downstairs');
  assert.equal(matterName('A'.repeat(33)), 'A'.repeat(32));
  assert.equal(matterName('Upstairs Bathroom and Landing Hot Water'), 'Upstairs Bathroom and Hot Water');
  assert.equal(matterName('é'.repeat(20)), 'é'.repeat(16));

  const { fake } = await setup({ zones: [h.zone({ name: 'The Very Long Upstairs Bathroom And Landing' })] });
  assert.ok(Buffer.byteLength(fake.endpoints.get(HEATING).accessory.displayName) <= 32);
});

test('a device offline at startup is shown unreachable once its endpoint exists', async () => {
  const fake = h.createMatter({ delay: 50 });
  const platform = new HiveMatterPlatform(
    { isMatterEnabled: () => true, matter: fake.matter },
    h.createLog(),
    h.recordCommands().commands,
    30,
  );
  const plug = h.plug({ online: false });

  await platform.updatePlug(plug);
  await platform.register({ zones: [], hotWater: [], plugs: [plug] });
  await h.settle();

  assert.equal(fake.state(PLUG, 'bridgedDeviceBasicInformation').reachable, false);
});

// ---- Commands and what follows them -----------------------------------------

/** Lights and plugs registered and polled once, beside the usual setup. */
async function setupDevices({ lights = [], plugs = [] }) {
  const run = await setup();
  const state = { zones: [h.zone()], hotWater: [h.hotWater()], lights, plugs };
  const poll = async (overrides = {}) => {
    for (const light of lights) {
      await run.platform.updateLight({ ...light, ...overrides });
    }
    for (const plug of plugs) {
      await run.platform.updatePlug({ ...plug, ...overrides });
    }
    await h.settle();
  };
  await run.platform.register(state);
  await poll();
  await poll();
  return { ...run, poll };
}

test('a thermostat command Hive refuses is put right by the next poll', async () => {
  const { fake, platform } = await setup();
  const refuse = async () => {
    throw new Error('HTTP 500');
  };
  platform.commands.setHeatingMode = refuse;
  platform.commands.setHeatingTarget = refuse;

  await assert.rejects(fake.controllerWrite(HEATING, { systemMode: SystemMode.Heat }));
  await assert.rejects(fake.controllerWrite(HEATING, { occupiedHeatingSetpoint: 2300 }));
  await platform.updateHeating(h.zone());
  await h.settle();

  assert.equal(fake.state(HEATING).systemMode, SystemMode.Auto);
  assert.equal(fake.state(HEATING).occupiedHeatingSetpoint, 2000);
});

test('a setpoint sent right after a mode change acts on the new mode', async () => {
  const { fake, sent } = await setup({ zones: [h.zone({ mode: 'MANUAL' })] });

  await fake.controllerWrite(HEATING, { systemMode: SystemMode.Auto });
  await fake.controllerWrite(HEATING, { occupiedHeatingSetpoint: 2100 });

  assert.deepEqual(sent, [
    ['setHeatingMode', 'zone-1', 'SCHEDULE'],
    ['setHeatingTarget', 'zone-1', 21, 'SCHEDULE'],
  ]);
});

test('light commands in quick succession build on each other', async () => {
  const { fake, sent } = await setupDevices({ lights: [h.light({ on: false, brightness: 50 })] });
  const { onOff, levelControl } = fake.endpoints.get(LIGHT).handlers;

  await levelControl.moveToLevel({ level: 127 });
  assert.deepEqual(sent, [], 'a plain level change leaves an off light off');
  await onOff.on();
  await levelControl.moveToLevel({ level: 127 });
  for (let i = 0; i < 3; i++) {
    await levelControl.step({ stepMode: 0, stepSize: 25 });
  }

  assert.deepEqual(sent.map((c) => c[2]), [
    { on: true }, { brightness: 50 }, { brightness: 60 }, { brightness: 70 }, { brightness: 80 },
  ]);
});

test('a refused command does not undo a later one', async () => {
  const { fake, sent, platform } = await setupDevices({ lights: [h.light({ on: false, brightness: 50 })] });
  const { onOff, levelControl } = fake.endpoints.get(LIGHT).handlers;
  const setLight = platform.commands.setLight;
  let refuse;
  platform.commands.setLight = () => new Promise((_, reject) => {
    refuse = reject;
  });
  const first = onOff.on();
  platform.commands.setLight = setLight;
  await levelControl.moveToLevelWithOnOff({ level: 203 });
  refuse(new Error('HTTP 500'));
  await assert.rejects(first);
  await levelControl.step({ stepMode: 0, stepSize: 25 });

  assert.deepEqual(sent.at(-1)[2], { brightness: 90 });
});

test('hot water that Hive never boosted goes back to off', async () => {
  const { fake, platform } = await setup();
  await fake.command(HOT_WATER, 'onOff', 'on', undefined, { onOff: true });
  await platform.updateHotWater(h.hotWater());
  await h.settle();

  assert.equal(fake.state(HOT_WATER, 'onOff').onOff, false);
});

test('a level matter.js moved without telling the plugin is put right by the next poll', async () => {
  const { fake, poll } = await setupDevices({ lights: [h.light({ brightness: 50 })] });
  assert.equal(fake.state(LIGHT, 'levelControl').currentLevel, 127);

  fake.state(LIGHT, 'levelControl').currentLevel = 177; // StepWithOnOff
  await poll();

  assert.equal(fake.state(LIGHT, 'levelControl').currentLevel, 127);
});

test('a polled colour reaches the xy values and both colour modes', async () => {
  const { fake, poll } = await setupDevices({ lights: [h.light()] });
  const colour = fake.state(LIGHT, 'colorControl');
  Object.assign(colour, { currentX: 41943, currentY: 21627, colorMode: 1, enhancedColorMode: 1 });

  await poll({ colourMode: 'COLOUR', hue: 240, saturation: 100 });

  const { colorMode, enhancedColorMode, currentX, currentY } = fake.state(LIGHT, 'colorControl');
  assert.deepEqual([colorMode, enhancedColorMode], [0, 0]);
  assert.deepEqual([(currentX / 65536).toFixed(2), (currentY / 65536).toFixed(2)], ['0.15', '0.06']);
});

test('a missing reading is null over Matter, never 0°C', async () => {
  const { fake } = await setup({
    zones: [h.zone({ currentTemperature: undefined, targetTemperature: undefined })],
  });

  assert.equal(fake.state(HEATING).localTemperature, null);
  assert.equal(fake.state(HEATING).occupiedHeatingSetpoint, 2000);
});

// ---- Light colour conversion -----------------------------------------------

test('xy colours convert to the hue and saturation Hive takes', () => {
  const { hueSaturationFromXy } = matterModule;
  // sRGB primaries, and D65 white.
  assert.deepEqual(hueSaturationFromXy(0.64, 0.33), { hue: 0, saturation: 100 });
  assert.deepEqual(hueSaturationFromXy(0.3, 0.6), { hue: 120, saturation: 100 });
  assert.deepEqual(hueSaturationFromXy(0.15, 0.06), { hue: 240, saturation: 100 });
  assert.equal(hueSaturationFromXy(0.3127, 0.329).saturation, 0);
});

test('hue and saturation convert to xy and back', () => {
  const { hueSaturationFromXy, xyFromHueSaturation } = matterModule;
  for (const [hue, saturation] of [[0, 100], [45, 65], [120, 100], [200, 90], [240, 100], [300, 40]]) {
    const { x, y } = xyFromHueSaturation(hue, saturation);
    const back = hueSaturationFromXy(x, y);
    assert.ok(Math.abs(back.hue - hue) <= 1 && Math.abs(back.saturation - saturation) <= 1, `${hue}/${saturation} -> ${JSON.stringify(back)}`);
  }
});
