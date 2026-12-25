const { test, beforeEach, afterEach, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const settings = require('../dist/settings');
const { HiveAuth } = require('../dist/hiveAuth');
const { HiveApi, TokenExpiredError } = require('../dist/hiveApi');
const { HiveThermostatPlatform } = require('../dist/platform');
const h = require('./helpers');

const { hap } = h;
const { HiveTimeoutError } = require('../dist/timeout');
const TOKENS = { idToken: 'id', accessToken: 'access', refreshToken: 'refresh-2' };
const COMMUNICATION_FAILURE = hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE;
const realFetch = globalThis.fetch;

const { STARTUP_RETRY_MIN_MS, CODE_WATCH_INTERVAL_MS } = settings;
beforeEach(() => {
  settings.STARTUP_RETRY_MIN_MS = 10;
  settings.CODE_WATCH_INTERVAL_MS = 5;
});
after(() => {
  settings.STARTUP_RETRY_MIN_MS = STARTUP_RETRY_MIN_MS;
  settings.CODE_WATCH_INTERVAL_MS = CODE_WATCH_INTERVAL_MS;
});

afterEach(() => {
  mock.restoreAll();
  globalThis.fetch = realFetch;
});

function cognitoError(code) {
  return Object.assign(new Error(code), { code, name: code });
}

function networkError() {
  return Object.assign(new Error('Network error'), { code: 'NetworkError' });
}

/**
 * Stub Hive: `refresh` and `login` stand in for Cognito, `getState` for the
 * Beekeeper read. Each records its calls.
 */
function stubHive({
  refresh = async () => TOKENS,
  login = async () => TOKENS,
  getState = async () => ({ zones: [h.zone()], hotWater: [h.hotWater()] }),
} = {}) {
  return {
    refresh: mock.method(HiveAuth.prototype, 'refreshFromToken', refresh),
    login: mock.method(HiveAuth.prototype, 'login', login),
    getState: mock.method(HiveApi.prototype, 'getState', getState),
  };
}

/** Construct the platform and let Homebridge finish launching. */
function launch(t, { stored, challenge, cached = [], config = {}, matter } = {}) {
  const storagePath = h.tempStorage();
  const tokenFile = path.join(storagePath, '.hive-thermostat-tokens.json');
  const challengeFile = path.join(storagePath, '.hive-thermostat-2fa.json');
  if (stored) {
    fs.writeFileSync(tokenFile, JSON.stringify(stored));
  }
  if (challenge) {
    fs.writeFileSync(challengeFile, JSON.stringify(challenge));
  }
  const homebridge = h.createHomebridge({ storagePath, matter });
  const log = h.createLog();
  const platform = new HiveThermostatPlatform(
    log,
    {
      platform: 'HiveThermostat',
      username: 'me@example.com',
      password: 'secret',
      enableMatter: false,
      ...config,
    },
    homebridge,
  );
  for (const accessory of cached) {
    platform.configureAccessory(accessory);
  }
  homebridge.emit('didFinishLaunching');
  t.after(() => homebridge.emit('shutdown'));
  /** Save a 2FA code in config.json, as the Homebridge UI does. */
  const saveCode = (smsCode) =>
    fs.writeFileSync(
      path.join(storagePath, 'config.json'),
      JSON.stringify({
        bridge: {},
        platforms: [
          { platform: 'Other', username: 'me@example.com', smsCode: '000000' },
          { platform: 'HiveThermostat', username: 'Me@Example.com', password: 'secret', smsCode },
        ],
      }),
    );
  return { platform, homebridge, log, tokenFile, challengeFile, saveCode };
}

function heatingAccessory(homebridge, accessories = homebridge.registered) {
  const uuid = hap.uuid.generate('hive-heating-zone-1');
  return accessories.find((a) => a.UUID === uuid);
}

function characteristic(accessory, type) {
  return accessory.getService(hap.Service.Thermostat).getCharacteristic(type);
}

const discovered = (homebridge) => () => homebridge.registered.length === 2;

// ---- Startup ----------------------------------------------------------------

test('a network failure at startup is retried with the stored token, not a fresh login', async (t) => {
  let attempts = 0;
  const hive = stubHive({
    refresh: async () => {
      if (attempts++ === 0) {
        throw networkError();
      }
      return TOKENS;
    },
  });
  const { homebridge, log } = launch(t, { stored: { refreshToken: 'stored', username: 'me@example.com' } });

  await h.until(discovered(homebridge));

  assert.equal(hive.refresh.mock.callCount(), 2);
  assert.equal(hive.login.mock.callCount(), 0);
  assert.ok(log.messages('warn').some((m) => m.includes('Retrying in')));
});

test('a rejected password is reported, not retried', async (t) => {
  const hive = stubHive({
    login: async () => {
      throw cognitoError('NotAuthorizedException');
    },
  });
  const { log } = launch(t);

  await h.until(() => log.messages('error').length > 0);
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(hive.login.mock.callCount(), 1);
  assert.match(log.messages('error')[0], /Hive startup failed: NotAuthorizedException/);
});

test('a revoked refresh token falls back to a fresh login, and the new token is stored', async (t) => {
  const hive = stubHive({
    refresh: async () => {
      throw cognitoError('NotAuthorizedException');
    },
  });
  const { homebridge, tokenFile } = launch(t, { stored: { refreshToken: 'revoked' } });

  await h.until(discovered(homebridge));

  assert.equal(hive.login.mock.callCount(), 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile, 'utf8')), {
    refreshToken: 'refresh-2',
    username: 'me@example.com',
  });
});

test('a session stored for a different account is not used', async (t) => {
  const hive = stubHive();
  const { homebridge } = launch(t, {
    stored: { refreshToken: 'theirs', username: 'someone@example.com' },
  });

  await h.until(discovered(homebridge));

  assert.equal(hive.refresh.mock.callCount(), 0);
  assert.equal(hive.login.mock.callCount(), 1);
});

test('a session stored before usernames were recorded is still used', async (t) => {
  const hive = stubHive();
  const { homebridge } = launch(t, { stored: { refreshToken: 'legacy' } });

  await h.until(discovered(homebridge));

  assert.equal(hive.refresh.mock.calls[0].arguments[0], 'legacy');
  assert.equal(hive.login.mock.callCount(), 0);
});

// ---- Cognito device ---------------------------------------------------------

const DEVICE = { username: 'cognito-user', key: 'eu-west-1_dev', groupKey: 'group', password: 'device-secret' };

test('the Cognito device is stored with the refresh token and handed back on restart', async (t) => {
  const hive = stubHive();
  mock.method(HiveAuth.prototype, 'device', () => DEVICE);
  const { homebridge, tokenFile } = launch(t, {
    stored: { refreshToken: 'stored', username: 'me@example.com', device: DEVICE },
  });

  await h.until(discovered(homebridge));

  assert.deepEqual(hive.refresh.mock.calls[0].arguments, ['stored', DEVICE]);
  assert.equal(hive.login.mock.callCount(), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile, 'utf8')), {
    refreshToken: 'refresh-2',
    username: 'me@example.com',
    device: DEVICE,
  });
  assert.equal((fs.statSync(tokenFile).mode & 0o777).toString(8), '600');
});

test('an incomplete stored device is ignored rather than sent', async (t) => {
  const hive = stubHive();
  const { homebridge } = launch(t, {
    stored: { refreshToken: 'stored', device: { ...DEVICE, password: undefined } },
  });

  await h.until(discovered(homebridge));

  assert.deepEqual(hive.refresh.mock.calls[0].arguments, ['stored', undefined]);
});

// ---- Accessory state --------------------------------------------------------

test('cached accessories report No Response, and refuse writes, until Hive answers', async (t) => {
  stubHive({ refresh: () => new Promise(() => {}) });
  const cached = new (h.createHomebridge().platformAccessory)(
    'Downstairs',
    hap.uuid.generate('hive-heating-zone-1'),
  );
  cached.context.hiveId = 'zone-1';
  launch(t, { stored: { refreshToken: 'stored' }, cached: [cached] });

  await assert.rejects(
    characteristic(cached, hap.Characteristic.CurrentTemperature).handleGetRequest(),
    (status) => status === COMMUNICATION_FAILURE,
  );
  await assert.rejects(
    characteristic(cached, hap.Characteristic.TargetTemperature).handleSetRequest(21),
    (status) => status === COMMUNICATION_FAILURE,
  );
});

test('accessories go unreachable after repeated failed polls, and recover', async (t) => {
  const hive = stubHive();
  const { platform, homebridge, log } = launch(t, { stored: { refreshToken: 'stored' } });
  await h.until(discovered(homebridge));
  const temperature = characteristic(heatingAccessory(homebridge), hap.Characteristic.CurrentTemperature);
  assert.equal(await temperature.handleGetRequest(), 19);

  hive.getState.mock.mockImplementation(async () => {
    throw new Error('Hive nodes/all failed: HTTP 503');
  });
  for (let poll = 1; poll < settings.STALE_AFTER_FAILED_POLLS; poll++) {
    await platform.pollOnce();
  }
  assert.equal(await temperature.handleGetRequest(), 19, 'still live before the threshold');

  await platform.pollOnce();
  await assert.rejects(temperature.handleGetRequest(), (status) => status === COMMUNICATION_FAILURE);
  assert.ok(log.messages('warn').some((m) => m.includes('reporting accessories as unreachable')));

  hive.getState.mock.mockImplementation(async () => ({
    zones: [h.zone({ currentTemperature: 20.5 })],
    hotWater: [h.hotWater()],
  }));
  await platform.pollOnce();
  assert.equal(await temperature.handleGetRequest(), 20.5);
});

test('a poll and a command that both need a refresh share one', async (t) => {
  const hive = stubHive();
  const { platform, homebridge } = launch(t, { stored: { refreshToken: 'stored' } });
  await h.until(discovered(homebridge));
  const before = hive.refresh.mock.callCount();

  const results = await Promise.all([platform.refreshTokens(), platform.refreshTokens()]);

  assert.deepEqual(results, [true, true]);
  assert.equal(hive.refresh.mock.callCount(), before + 1);
});

test('a temperature change on the schedule keeps the zone on its schedule', async (t) => {
  stubHive();
  const writes = [];
  globalThis.fetch = async (url, init) => {
    writes.push(JSON.parse(init.body));
    return new Response('{}', { status: 200 });
  };
  const { homebridge } = launch(t, { stored: { refreshToken: 'stored' } });
  await h.until(discovered(homebridge));
  const accessory = heatingAccessory(homebridge);

  await characteristic(accessory, hap.Characteristic.TargetTemperature).handleSetRequest(21);

  assert.deepEqual(writes, [{ target: 21 }]);
  assert.equal(
    await characteristic(accessory, hap.Characteristic.TargetHeatingCoolingState).handleGetRequest(),
    hap.Characteristic.TargetHeatingCoolingState.AUTO,
  );
});

test('a login that times out is not retried, since each attempt can text a 2FA code', async (t) => {
  const hive = stubHive({
    login: async () => {
      throw new HiveTimeoutError('Hive login', 15_000);
    },
  });
  const { log } = launch(t);

  await h.until(() => log.messages('error').length > 0);
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(hive.login.mock.callCount(), 1);
  assert.match(log.messages('error')[0], /Hive login timed out.*restart Homebridge/);
});

// ---- 2FA ---------------------------------------------------------------------
//
// Cognito accepts a code only for the login that sent it, and every login
// sends a new code. So a code is always checked against the stored challenge,
// never sent to a fresh login.

const { HiveSmsRequired } = require('../dist/hiveAuth');

function challengeFrom(session) {
  return { username: 'cognito-user', session, type: 'SMS_MFA', destination: '+********1234' };
}

/** Logins each raise a new challenge: s1, s2, … */
function stubSmsLogin(submit = async () => TOKENS) {
  let logins = 0;
  const hive = stubHive({
    login: async () => {
      throw new HiveSmsRequired(challengeFrom(`s${++logins}`));
    },
  });
  hive.submit = mock.method(HiveAuth.prototype, 'submitSms', submit);
  return hive;
}

const submitted = (hive) => hive.submit.mock.calls.map((c) => [c.arguments[0], c.arguments[1].session]);

test('a code saved in the config after the SMS is checked against that login, without a restart', async (t) => {
  const hive = stubSmsLogin();
  // The code from an earlier login is still in the config, as in issue #1.
  const { homebridge, log, tokenFile, challengeFile, saveCode } =
    launch(t, { config: { smsCode: '111111' } });

  await h.until(() => fs.existsSync(challengeFile));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(hive.submit.mock.callCount(), 0, 'the stale code is never submitted');
  assert.ok(log.messages('warn').some((m) => m.includes('sent to +********1234') && m.includes('you can click Close')));

  saveCode(' 222 222 ');
  await h.until(discovered(homebridge));

  assert.deepEqual(submitted(hive), [['222222', 's1']]);
  assert.equal(hive.login.mock.callCount(), 1);
  assert.equal(fs.existsSync(challengeFile), false);
  assert.equal(JSON.parse(fs.readFileSync(tokenFile, 'utf8')).refreshToken, 'refresh-2');
});

test('the 2FA challenge is stored privately', async (t) => {
  stubSmsLogin();
  const { challengeFile } = launch(t);

  await h.until(() => fs.existsSync(challengeFile));

  const stored = JSON.parse(fs.readFileSync(challengeFile, 'utf8'));
  assert.equal(stored.challenge.session, 's1');
  assert.equal(stored.username, 'me@example.com');
  assert.equal(fs.statSync(challengeFile).mode & 0o777, 0o600);
  assert.deepEqual(
    fs.readdirSync(path.dirname(challengeFile)).filter((f) => f.endsWith('.tmp')),
    [],
    'written in one step, leaving nothing behind',
  );
});

test('a restart with the code in the config answers the stored login instead of starting another', async (t) => {
  const hive = stubSmsLogin();
  const { homebridge } = launch(t, {
    config: { smsCode: '222222' },
    challenge: { username: 'me@example.com', challenge: challengeFrom('s-before-restart'), sentAt: Date.now() - 60_000, staleCode: '111111' },
  });

  await h.until(discovered(homebridge));

  assert.equal(hive.login.mock.callCount(), 0, 'no new SMS is sent');
  assert.deepEqual(submitted(hive), [['222222', 's-before-restart']]);
});

test('a restart while still waiting for the code does not text another one', async (t) => {
  const hive = stubSmsLogin();
  const { log, saveCode, homebridge } = launch(t, {
    config: { smsCode: '111111' },
    challenge: { username: 'me@example.com', challenge: challengeFrom('s1'), sentAt: Date.now() - 60_000, staleCode: '111111' },
  });

  await h.until(() => log.messages('info').some((m) => m.includes('still waiting for the 2FA code')));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(hive.login.mock.callCount(), 0);
  assert.equal(hive.submit.mock.callCount(), 0);

  saveCode('222222');
  await h.until(discovered(homebridge));
  assert.deepEqual(submitted(hive), [['222222', 's1']]);
});

test('a stored challenge past Cognito\'s limit, or for another account, starts a new login', async (t) => {
  for (const challenge of [
    { username: 'me@example.com', challenge: challengeFrom('old'), sentAt: Date.now() - 16 * 60_000 },
    { username: 'someone@else.com', challenge: challengeFrom('theirs'), sentAt: Date.now() },
  ]) {
    mock.restoreAll();
    const hive = stubSmsLogin();
    const { challengeFile } = launch(t, { challenge });

    await h.until(() => hive.login.mock.callCount() === 1);
    await h.until(() => JSON.parse(fs.readFileSync(challengeFile, 'utf8')).challenge.session === 's1');
  }
});

test('a wrong code is reported and a corrected one is accepted on the same login', async (t) => {
  const hive = stubSmsLogin(async (code) => {
    if (code !== '222222') {
      throw cognitoError('CodeMismatchException');
    }
    return TOKENS;
  });
  const { homebridge, log, saveCode } = launch(t);
  await h.until(() => hive.login.mock.callCount() === 1);

  saveCode('999999');
  await h.until(() => log.messages('error').some((m) => /2FA code rejected/.test(m)));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(hive.submit.mock.callCount(), 1, 'a rejected code is not resent');

  saveCode('222222');
  await h.until(discovered(homebridge));
  assert.deepEqual(submitted(hive), [['999999', 's1'], ['222222', 's1']]);
  assert.equal(hive.login.mock.callCount(), 1);
});

test('a code for an expired login sends a new one, and that one is accepted', async (t) => {
  const hive = stubSmsLogin(async (_code, challenge) => {
    if (challenge.session === 's1') {
      throw cognitoError('NotAuthorizedException');
    }
    return TOKENS;
  });
  const { homebridge, log, saveCode } = launch(t);
  await h.until(() => hive.login.mock.callCount() === 1);

  saveCode('222222');
  await h.until(() => hive.login.mock.callCount() === 2);
  assert.ok(log.messages('warn').some((m) => m.includes('expired')));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(hive.submit.mock.callCount(), 1, 'the expired code is not tried on the new login');

  saveCode('333333');
  await h.until(discovered(homebridge));
  assert.deepEqual(submitted(hive), [['222222', 's1'], ['333333', 's2']]);
});

test('a 2FA code that could not be submitted is retried, not sent to a fresh login', async (t) => {
  let attempts = 0;
  const hive = stubSmsLogin(async () => {
    if (attempts++ === 0) {
      throw networkError();
    }
    return TOKENS;
  });
  const { homebridge, log, saveCode } = launch(t);
  await h.until(() => hive.login.mock.callCount() === 1);

  saveCode('222222');
  await h.until(discovered(homebridge));

  assert.equal(hive.login.mock.callCount(), 1);
  assert.deepEqual(submitted(hive), [['222222', 's1'], ['222222', 's1']]);
  assert.ok(log.messages('warn').some((m) => /could not submit the 2FA code/.test(m)));
});

test('a new sign-in for an expired code that could not reach Hive is tried again', async (t) => {
  const hive = stubSmsLogin(async (_code, challenge) => {
    if (challenge.session === 's1') {
      throw cognitoError('NotAuthorizedException');
    }
    return TOKENS;
  });
  let logins = 0;
  hive.login.mock.mockImplementation(async () => {
    if (++logins === 2) {
      throw networkError();
    }
    throw new HiveSmsRequired(challengeFrom(`s${logins}`));
  });
  const { homebridge, log, saveCode } = launch(t);
  await h.until(() => logins === 1);

  saveCode('222222');
  await h.until(() => logins === 3);
  assert.ok(log.messages('warn').some((m) => /could not start a new sign-in/.test(m)));
  assert.equal(log.messages('error').length, 0);

  saveCode('333333');
  await h.until(discovered(homebridge));
  assert.deepEqual(submitted(hive), [['222222', 's1'], ['222222', 's1'], ['333333', 's3']]);
});

test('a session Hive rejects later is replaced by signing in again, without a restart', async (t) => {
  const hive = stubSmsLogin();
  const { platform, homebridge, log, tokenFile, saveCode } =
    launch(t, { stored: { refreshToken: 'stored', username: 'me@example.com' } });
  await h.until(discovered(homebridge));
  assert.equal(hive.login.mock.callCount(), 0);
  const temperature = characteristic(heatingAccessory(homebridge), hap.Characteristic.CurrentTemperature);

  hive.refresh.mock.mockImplementation(async () => {
    throw cognitoError('NotAuthorizedException');
  });
  hive.getState.mock.mockImplementationOnce(async () => {
    throw new TokenExpiredError();
  });
  await platform.pollOnce();

  await h.until(() => hive.login.mock.callCount() === 1);
  assert.ok(log.messages('warn').some((m) => m.includes('session was rejected') && m.includes('2FA Code')));
  assert.ok(log.messages('warn').some((m) => m.includes('two-factor authentication')));
  assert.equal(fs.existsSync(tokenFile), false, 'the refused token is not kept for a restart to try');
  await assert.rejects(temperature.handleGetRequest(), (status) => status === COMMUNICATION_FAILURE);

  const refreshes = hive.refresh.mock.callCount();
  await platform.pollOnce();
  assert.equal(hive.refresh.mock.callCount(), refreshes, 'a refused token is not tried every poll');

  saveCode('222222');
  await h.until(() => fs.existsSync(tokenFile));
  await platform.pollOnce();
  assert.equal(await temperature.handleGetRequest(), 19);
  assert.deepEqual(submitted(hive), [['222222', 's1']]);
  assert.equal(homebridge.registered.length, 2, 'the same accessories carry on');
  assert.deepEqual(homebridge.unregistered, []);
});

test('an empty answer from Hive at startup keeps the accessories it already had', async (t) => {
  stubHive({ getState: async () => ({ zones: [], hotWater: [], plugs: [], lights: [], sensors: [] }) });
  const cached = new (h.createHomebridge().platformAccessory)(
    'Downstairs',
    hap.uuid.generate('hive-heating-zone-1'),
  );
  cached.context.hiveId = 'zone-1';
  const { homebridge, log } = launch(t, { stored: { refreshToken: 'stored' }, cached: [cached] });

  await h.until(() => log.messages('warn').some((m) => m.includes('no supported devices')));

  assert.deepEqual(homebridge.unregistered, []);
  await assert.rejects(
    characteristic(cached, hap.Characteristic.CurrentTemperature).handleGetRequest(),
    (status) => status === COMMUNICATION_FAILURE,
  );
});

test('a target outside the range Hive accepts is shown at the nearest end of it', async (t) => {
  stubHive({
    getState: async () => ({ zones: [h.zone({ mode: 'OFF', targetTemperature: 1 })], hotWater: [h.hotWater()] }),
  });
  const { homebridge } = launch(t, { stored: { refreshToken: 'stored' } });
  await h.until(discovered(homebridge));
  const target = characteristic(heatingAccessory(homebridge), hap.Characteristic.TargetTemperature);
  const warnings = [];
  target.on('characteristic-warning', (warning) => warnings.push(warning));

  assert.equal(target.value, settings.HIVE_MIN_TEMP);
  assert.equal(await target.handleGetRequest(), settings.HIVE_MIN_TEMP);
  assert.deepEqual(warnings, [], 'HAP is not left to clamp it, with a warning each time');
});

test('a Matter registration Homebridge refuses at startup is retried on the next poll', async (t) => {
  stubHive();
  let refusing = true;
  const fake = h.createMatter({ throws: () => refusing });
  const { platform, homebridge, log } = launch(t, {
    stored: { refreshToken: 'stored' },
    config: { enableMatter: true },
    matter: fake.matter,
  });
  await h.until(discovered(homebridge));
  await h.until(() => log.messages('warn').some((m) => m.includes('could not register Matter accessory')));
  assert.equal(fake.endpoints.size, 0);

  refusing = false;
  await platform.pollOnce();
  await h.settle();

  assert.deepEqual([...fake.endpoints.keys()].sort(), ['hive-matter-heating-zone-1', 'hive-matter-hotwater-hw-1']);
  assert.equal(fake.state('hive-matter-heating-zone-1').localTemperature, 1900);
  assert.equal(log.messages('error').length, 0);
});

test('without credentials, cached accessories still report No Response', async (t) => {
  stubHive();
  const cached = new (h.createHomebridge().platformAccessory)(
    'Downstairs',
    hap.uuid.generate('hive-heating-zone-1'),
  );
  cached.context.hiveId = 'zone-1';
  launch(t, { cached: [cached], config: { password: '' } });

  await assert.rejects(
    characteristic(cached, hap.Characteristic.CurrentTemperature).handleGetRequest(),
    (status) => status === COMMUNICATION_FAILURE,
  );
});

test('a product missing from a successful poll is reported unreachable', async (t) => {
  const hive = stubHive();
  const { platform, homebridge } = launch(t, { stored: { refreshToken: 'stored' } });
  await h.until(discovered(homebridge));
  const temperature = characteristic(heatingAccessory(homebridge), hap.Characteristic.CurrentTemperature);

  hive.getState.mock.mockImplementation(async () => ({ zones: [], hotWater: [h.hotWater()] }));
  await platform.pollOnce();

  await assert.rejects(temperature.handleGetRequest(), (status) => status === COMMUNICATION_FAILURE);
});

// ---- Radiator valves --------------------------------------------------------

function valveAccessory(homebridge, accessories = homebridge.registered) {
  const uuid = hap.uuid.generate('hive-heating-trv-room-1');
  return accessories.find((a) => a.UUID === uuid);
}

function battery(accessory, type) {
  return accessory.getService(hap.Service.Battery).getCharacteristic(type);
}

test('a radiator valve room is a thermostat with a battery, written to its own node', async (t) => {
  stubHive({
    getState: async () => ({ zones: [h.zone(), h.radiatorValve({ battery: 15 })], hotWater: [] }),
  });
  const writes = [];
  globalThis.fetch = async (url, init) => {
    writes.push([new URL(url).pathname, JSON.parse(init.body)]);
    return new Response('{}', { status: 200 });
  };
  const { homebridge, log } = launch(t, { stored: { refreshToken: 'stored' } });
  await h.until(discovered(homebridge));
  const valve = valveAccessory(homebridge);

  assert.equal(valve.context.hiveType, 'trvcontrol');
  assert.equal(
    valve.getService(hap.Service.AccessoryInformation).getCharacteristic(hap.Characteristic.Model).value,
    'Radiator Valve',
  );
  assert.equal(await battery(valve, hap.Characteristic.BatteryLevel).handleGetRequest(), 15);
  assert.equal(
    await battery(valve, hap.Characteristic.StatusLowBattery).handleGetRequest(),
    hap.Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW,
  );
  // AA batteries: never chargeable. Checked as the stored value, which HAP
  // sends instead of asking when the Home app reloads within 5s.
  assert.equal(
    battery(valve, hap.Characteristic.ChargingState).value,
    hap.Characteristic.ChargingState.NOT_CHARGEABLE,
  );
  assert.equal(heatingAccessory(homebridge).getService(hap.Service.Battery), undefined);
  assert.ok(log.messages('info').some((m) => m.includes('Discovered radiator valve "Bedroom"')));

  await characteristic(valve, hap.Characteristic.TargetTemperature).handleSetRequest(21);
  await characteristic(valve, hap.Characteristic.TargetHeatingCoolingState)
    .handleSetRequest(hap.Characteristic.TargetHeatingCoolingState.OFF);

  assert.deepEqual(writes, [
    ['/1.0/nodes/trvcontrol/trv-room-1', { target: 21 }],
    ['/1.0/nodes/trvcontrol/trv-room-1', { mode: 'OFF' }],
  ]);
});

test('a radiator valve with no battery reading gets no Battery service, rather than a false 0%', async (t) => {
  const hive = stubHive({
    getState: async () => ({ zones: [h.zone(), h.radiatorValve({ battery: undefined })], hotWater: [] }),
  });
  const { platform, homebridge } = launch(t, { stored: { refreshToken: 'stored' } });
  await h.until(discovered(homebridge));
  const valve = valveAccessory(homebridge);

  assert.equal(valve.getService(hap.Service.Battery), undefined);

  hive.getState.mock.mockImplementation(async () => ({
    zones: [h.zone(), h.radiatorValve({ battery: 70 })],
    hotWater: [],
  }));
  await platform.pollOnce();
  assert.equal(await battery(valve, hap.Characteristic.BatteryLevel).handleGetRequest(), 70);

  // A later poll without a reading keeps the last real one.
  hive.getState.mock.mockImplementation(async () => ({
    zones: [h.zone(), h.radiatorValve({ battery: undefined })],
    hotWater: [],
  }));
  await platform.pollOnce();
  assert.equal(await battery(valve, hap.Characteristic.BatteryLevel).handleGetRequest(), 70);
  assert.equal(
    await battery(valve, hap.Characteristic.StatusLowBattery).handleGetRequest(),
    hap.Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL,
  );
});

test('a cached radiator valve is reused as one, keeping its Battery service and node', async (t) => {
  stubHive({
    getState: async () => ({ zones: [h.radiatorValve()], hotWater: [] }),
  });
  const writes = [];
  globalThis.fetch = async (url) => {
    writes.push(new URL(url).pathname);
    return new Response('{}', { status: 200 });
  };
  const cached = new (h.createHomebridge().platformAccessory)(
    'Bedroom',
    hap.uuid.generate('hive-heating-trv-room-1'),
  );
  Object.assign(cached.context, { hiveId: 'trv-room-1', hiveType: 'trvcontrol' });
  cached.addService(hap.Service.Battery);
  const { homebridge, log } = launch(t, { stored: { refreshToken: 'stored' }, cached: [cached] });
  await h.until(() => log.messages('info').some((m) => m.includes('Discovered radiator valve')));

  assert.equal(homebridge.registered.length, 0, 'the cached accessory is reused');
  assert.equal(await battery(cached, hap.Characteristic.BatteryLevel).handleGetRequest(), 80);
  assert.equal(
    battery(cached, hap.Characteristic.ChargingState).value,
    hap.Characteristic.ChargingState.NOT_CHARGEABLE,
    'a cached Battery service starts at HAP\'s NOT_CHARGING until set',
  );
  await characteristic(cached, hap.Characteristic.TargetTemperature).handleSetRequest(21);
  assert.deepEqual(writes, ['/1.0/nodes/trvcontrol/trv-room-1']);
});

// ---- Plugs, lights and sensors ----------------------------------------------

const { plug, light } = h;

function sensor(overrides = {}) {
  return { id: 'sensor-1', type: 'contactsensor', name: 'Back Door', online: true, triggered: false, battery: 80, ...overrides };
}

function byUuid(homebridge, name) {
  return homebridge.registered.find((a) => a.UUID === hap.uuid.generate(name));
}

/** Launch with plugs, lights and sensors on the account; records Hive writes. */
async function launchDevices(t, state = {}, config = {}) {
  const hive = stubHive({
    getState: async () => ({
      zones: [], hotWater: [], plugs: [plug()], lights: [light()], sensors: [sensor()], ...state,
    }),
  });
  const writes = [];
  globalThis.fetch = async (url, init) => {
    writes.push([new URL(url).pathname, JSON.parse(init.body)]);
    return new Response('{}', { status: 200 });
  };
  const launched = launch(t, { stored: { refreshToken: 'stored' }, config });
  await h.until(() => launched.log.messages('info').some((m) => m.startsWith('Discovered')));
  await h.settle();
  return { ...launched, hive, writes };
}

test('a plug is an Outlet whose switch writes its own node', async (t) => {
  const { homebridge, writes } = await launchDevices(t);
  const outlet = byUuid(homebridge, 'hive-plug-plug-1').getService(hap.Service.Outlet);

  assert.equal(await outlet.getCharacteristic(hap.Characteristic.On).handleGetRequest(), false);
  await outlet.getCharacteristic(hap.Characteristic.On).handleSetRequest(true);

  assert.deepEqual(writes, [['/1.0/nodes/activeplug/plug-1', { status: 'ON' }]]);
});

test('a light dims in Hive\'s 5% steps and converts colour temperature to kelvin', async (t) => {
  const { homebridge, writes } = await launchDevices(t);
  const bulb = byUuid(homebridge, 'hive-light-light-1').getService(hap.Service.Lightbulb);
  const set = (type, value) => bulb.getCharacteristic(type).handleSetRequest(value);

  await set(hap.Characteristic.Brightness, 37);
  await set(hap.Characteristic.Brightness, 1);
  await set(hap.Characteristic.Brightness, 0);
  await set(hap.Characteristic.ColorTemperature, 250);

  assert.deepEqual(writes.map(([, body]) => body), [
    { status: 'ON', brightness: 35 },
    { status: 'ON', brightness: 5 },
    // Zero sends nothing: the On write that comes with it turns the light off.
    { colourMode: 'WHITE', colourTemperature: 4000 },
  ]);
  const range = bulb.getCharacteristic(hap.Characteristic.ColorTemperature).props;
  assert.deepEqual([range.minValue, range.maxValue], [153, 370]);
});

test('a light\'s hue and saturation reach Hive as one write', async (t) => {
  const { homebridge, writes } = await launchDevices(t);
  const bulb = byUuid(homebridge, 'hive-light-light-1').getService(hap.Service.Lightbulb);

  await Promise.all([
    bulb.getCharacteristic(hap.Characteristic.Hue).handleSetRequest(200),
    bulb.getCharacteristic(hap.Characteristic.Saturation).handleSetRequest(90),
  ]);

  assert.deepEqual(writes, [[
    '/1.0/nodes/colourtuneablelight/light-1',
    { colourMode: 'COLOUR', hue: '200', saturation: '90', value: '100' },
  ]]);
});

test('a dimmable light has no colour controls, and a colour light has all of them', async (t) => {
  const { homebridge } = await launchDevices(t, {
    lights: [light({ id: 'warm', type: 'warmwhitelight', colourTemperature: undefined }), light()],
  });
  const has = (name, type) =>
    byUuid(homebridge, name).getService(hap.Service.Lightbulb).testCharacteristic(type);

  assert.equal(has('hive-light-warm', hap.Characteristic.ColorTemperature), false);
  assert.equal(has('hive-light-warm', hap.Characteristic.Hue), false);
  assert.equal(has('hive-light-light-1', hap.Characteristic.ColorTemperature), true);
  assert.equal(has('hive-light-light-1', hap.Characteristic.Hue), true);
});

test('sensors report contact and motion, with a battery', async (t) => {
  const { homebridge } = await launchDevices(t, {
    sensors: [sensor({ triggered: true }), sensor({ id: 'motion-1', type: 'motionsensor', triggered: true, battery: 10 })],
  });
  const contact = byUuid(homebridge, 'hive-sensor-sensor-1');
  const motion = byUuid(homebridge, 'hive-sensor-motion-1');

  assert.equal(
    await contact.getService(hap.Service.ContactSensor)
      .getCharacteristic(hap.Characteristic.ContactSensorState).handleGetRequest(),
    hap.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED,
  );
  assert.equal(
    await motion.getService(hap.Service.MotionSensor)
      .getCharacteristic(hap.Characteristic.MotionDetected).handleGetRequest(),
    true,
  );
  assert.equal(
    await motion.getService(hap.Service.Battery)
      .getCharacteristic(hap.Characteristic.StatusLowBattery).handleGetRequest(),
    hap.Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW,
  );
});

test('a kind of device turned off in the config is left out, and removed if cached', async (t) => {
  const cached = new (h.createHomebridge().platformAccessory)('Lounge', hap.uuid.generate('hive-light-light-1'));
  Object.assign(cached.context, { hiveId: 'light-1', hiveType: 'colourtuneablelight' });
  stubHive({
    getState: async () => ({ zones: [], hotWater: [], plugs: [plug()], lights: [light()], sensors: [sensor()] }),
  });
  const { homebridge, log } = launch(t, {
    stored: { refreshToken: 'stored' },
    cached: [cached],
    config: { enableLights: false },
  });
  await h.until(() => log.messages('info').some((m) => m.startsWith('Discovered plug')));
  await h.settle();

  assert.ok(!log.messages('info').some((m) => m.startsWith('Discovered light')));
  assert.deepEqual(homebridge.unregistered, [cached]);
  assert.ok(byUuid(homebridge, 'hive-plug-plug-1'));
  assert.ok(byUuid(homebridge, 'hive-sensor-sensor-1'));
});

// ---- Stored values match what the plugin serves -----------------------------
//
// HAP answers an /accessories request that comes within 5s of the last one
// from each characteristic's stored value, without calling its get handler.
// A stored value left at HAP's default — or out of step with the handler —
// is then what the Home app shows.

/** Every Hive device type the plugin exposes, in states unlike HAP's defaults. */
function everyDevice() {
  return {
    zones: [
      h.zone({ mode: 'MANUAL', heating: true, currentTemperature: 18.5, targetTemperature: 21 }),
      h.radiatorValve({ mode: 'OFF', battery: 15 }),
    ],
    hotWater: [h.hotWater({ on: true, boosting: true })],
    plugs: [plug({ on: true, inUse: true })],
    lights: [
      light({ id: 'warm', type: 'warmwhitelight', on: true, brightness: 35, colourTemperature: undefined, colourTemperatureRange: undefined, colourMode: undefined, hue: undefined, saturation: undefined }),
      light({ id: 'tune', type: 'tuneablelight', colourTemperature: 4000, colourMode: undefined, hue: undefined, saturation: undefined }),
      light({ id: 'colour', colourMode: 'COLOUR', hue: 200, saturation: 90 }),
    ],
    sensors: [
      sensor({ triggered: true, battery: 10 }),
      sensor({ id: 'motion-1', type: 'motionsensor', name: 'Landing', triggered: true, battery: 60 }),
    ],
  };
}

/** Each readable characteristic whose stored value differs from its get handler's. */
async function storedMismatches(accessories) {
  const mismatches = [];
  for (const accessory of accessories) {
    for (const service of accessory.accessory.services) {
      for (const c of service.characteristics) {
        if (!c.props.perms.includes('pr')) {
          continue;
        }
        // Read first: a get stores what it served, hiding the difference.
        const stored = c.value;
        const served = await c.handleGetRequest();
        if (JSON.stringify(served) !== JSON.stringify(stored)) {
          mismatches.push(`${accessory.displayName} / ${service.displayName} / ${c.displayName}: stored ${stored}, served ${served}`);
        }
      }
    }
  }
  return mismatches;
}

test('every device\'s stored HomeKit values match what the plugin serves', async (t) => {
  const { homebridge } = await launchDevices(t, everyDevice());
  assert.equal(homebridge.registered.length, 9);

  assert.deepEqual(await storedMismatches(homebridge.registered), []);
});

test('battery devices report that they cannot charge', async (t) => {
  const { homebridge } = await launchDevices(t, everyDevice());
  const withBattery = homebridge.registered.filter((a) => a.getService(hap.Service.Battery));

  assert.deepEqual(withBattery.map((a) => a.displayName).sort(), ['Back Door', 'Bedroom', 'Landing']);
  for (const accessory of withBattery) {
    assert.equal(
      battery(accessory, hap.Characteristic.ChargingState).value,
      hap.Characteristic.ChargingState.NOT_CHARGEABLE,
      accessory.displayName,
    );
  }
});

test('narrowing a light\'s colour temperature range raises no HAP warnings', async (t) => {
  const warn = mock.method(console, 'warn', () => {});
  const { homebridge } = await launchDevices(t, {
    // No reading, so the value the characteristic starts with stays put.
    lights: [light({ colourTemperature: undefined })],
  });
  const bulb = byUuid(homebridge, 'hive-light-light-1').getService(hap.Service.Lightbulb);
  const colourTemperature = bulb.getCharacteristic(hap.Characteristic.ColorTemperature);

  assert.deepEqual(
    warn.mock.calls.map((c) => String(c.arguments[0])).filter((m) => m.includes('illegal value')),
    [],
  );
  assert.deepEqual([colourTemperature.props.minValue, colourTemperature.props.maxValue], [153, 370]);
  assert.equal(colourTemperature.value, 153);
});

// ---- Discovery and polling --------------------------------------------------

test('devices that first appear after startup are registered, over Matter too', async (t) => {
  let state = { zones: [], hotWater: [] };
  stubHive({ getState: async () => structuredClone(state) });
  const fake = h.createMatter();
  const { platform, homebridge, log } = launch(t, {
    stored: { refreshToken: 'stored' },
    config: { enableMatter: true },
    matter: fake.matter,
  });
  await h.until(() => log.messages('warn').some((m) => m.includes('no supported devices')));
  await h.settle();
  assert.equal(homebridge.registered.length, 0);

  state = { zones: [h.zone()], hotWater: [h.hotWater()] };
  await platform.pollOnce();
  assert.equal(homebridge.registered.length, 2);
  assert.deepEqual([...fake.endpoints.keys()].sort(), ['hive-matter-heating-zone-1', 'hive-matter-hotwater-hw-1']);

  state.zones.push(h.radiatorValve());
  await platform.pollOnce();
  await platform.pollOnce();
  await h.settle();
  assert.equal(homebridge.registered.length, 3, 'the new device is registered once');
  assert.equal(
    await characteristic(valveAccessory(homebridge), hap.Characteristic.CurrentTemperature).handleGetRequest(),
    19,
  );
  assert.deepEqual(
    fake.calls.registered.filter((uuid) => uuid === 'hive-matter-heating-trv-room-1').length,
    1,
  );
  assert.deepEqual(fake.calls.conflicts, []);
});

test('a product missing from a poll is unreachable over Matter, and comes back', async (t) => {
  const hive = stubHive();
  const fake = h.createMatter();
  const { platform, homebridge } = launch(t, {
    stored: { refreshToken: 'stored' },
    config: { enableMatter: true },
    matter: fake.matter,
  });
  await h.until(discovered(homebridge));
  await h.until(() => fake.endpoints.size === 2);
  await h.settle();
  const reachable = (uuid) => fake.state(uuid, 'bridgedDeviceBasicInformation').reachable;

  hive.getState.mock.mockImplementation(async () => ({ zones: [], hotWater: [h.hotWater()] }));
  await platform.pollOnce();
  await h.settle();
  assert.equal(reachable('hive-matter-heating-zone-1'), false);
  assert.equal(reachable('hive-matter-hotwater-hw-1'), true);

  hive.getState.mock.mockImplementation(async () => ({ zones: [h.zone()], hotWater: [h.hotWater()] }));
  await platform.pollOnce();
  await h.settle();
  assert.equal(reachable('hive-matter-heating-zone-1'), true);
});

test('a device HomeKit refuses does not stop the others', async (t) => {
  stubHive({
    getState: async () => ({ zones: [h.zone({ id: 'bad', name: '' }), h.zone()], hotWater: [] }),
  });
  const { platform, homebridge, log } = launch(t, { stored: { refreshToken: 'stored' } });
  await h.until(() => homebridge.registered.length === 1);
  await platform.pollOnce();

  assert.ok(heatingAccessory(homebridge));
  assert.equal(log.messages('error').filter((m) => m.includes('to HomeKit')).length, 1, 'reported once');
  assert.ok(!log.messages('error').some((m) => m.includes('could not sign in')));
});

test('the poll interval stays within the settings form\'s range', (t) => {
  const interval = (pollInterval) => launch(t, { config: { pollInterval, password: '' } }).platform.pollIntervalMs;
  stubHive();

  assert.equal(interval(3_600_000), 300_000);
  assert.equal(interval(60), 60_000);
  assert.equal(interval(1), 15_000);
});

test('turning Matter off removes the Matter accessories registered before', async (t) => {
  const { MATTER_CLEANUP_RETRY_MS } = settings;
  settings.MATTER_CLEANUP_RETRY_MS = 5;
  t.after(() => {
    settings.MATTER_CLEANUP_RETRY_MS = MATTER_CLEANUP_RETRY_MS;
  });
  const fake = h.createMatter();
  // Homebridge refuses until its Matter server has started.
  const unregister = fake.matter.unregisterPlatformAccessories;
  let refusals = 1;
  fake.matter.unregisterPlatformAccessories = async (...args) => {
    if (refusals-- > 0) {
      throw new Error('still starting');
    }
    return unregister(...args);
  };
  const homebridge = h.createHomebridge({ storagePath: h.tempStorage(), matter: fake.matter });
  const platform = new HiveThermostatPlatform(
    h.createLog(),
    { platform: 'HiveThermostat', enableMatter: false },
    homebridge,
  );
  const cached = { UUID: 'hive-matter-heating-zone-1', displayName: 'Downstairs', context: {}, clusters: {} };
  fake.restore(cached);
  platform.configureMatterAccessory(cached);
  homebridge.emit('didFinishLaunching');
  t.after(() => homebridge.emit('shutdown'));

  await h.until(() => fake.endpoints.size === 0);
  assert.deepEqual(fake.calls.unregistered, ['hive-matter-heating-zone-1']);
});

// ---- Commands ---------------------------------------------------------------

/** Launch with one heating zone and hot water; records Hive writes. */
async function launchHeating(t, state = {}) {
  const hive = stubHive({
    getState: async () => ({ zones: [h.zone()], hotWater: [h.hotWater()], ...state }),
  });
  const writes = [];
  globalThis.fetch = async (url, init) => {
    writes.push(JSON.parse(init.body));
    return new Response('{}', { status: 200 });
  };
  const launched = launch(t, { stored: { refreshToken: 'stored' } });
  await h.until(discovered(launched.homebridge));
  return { ...launched, hive, writes };
}

test('a scene\'s mode and temperature are carried out together, in either order', async (t) => {
  const { TargetHeatingCoolingState: Mode, TargetTemperature } = hap.Characteristic;
  const cases = [
    ['MANUAL', Mode.AUTO, [{ mode: 'SCHEDULE' }, { target: 21 }], Mode.AUTO],
    ['MANUAL', Mode.OFF, [{ mode: 'OFF' }], Mode.OFF],
    ['SCHEDULE', Mode.HEAT, [{ mode: 'MANUAL', target: 21 }], Mode.HEAT],
  ];
  for (const temperatureFirst of [false, true]) {
    for (const [from, to, expected, shown] of cases) {
      const { homebridge, writes } = await launchHeating(t, { zones: [h.zone({ mode: from })] });
      const accessory = heatingAccessory(homebridge);
      const scene = [
        () => characteristic(accessory, Mode).handleSetRequest(to),
        () => characteristic(accessory, TargetTemperature).handleSetRequest(21),
      ];
      await Promise.all((temperatureFirst ? scene.reverse() : scene).map((write) => write()));

      assert.deepEqual(writes, expected);
      assert.equal(await characteristic(accessory, Mode).handleGetRequest(), shown);
      mock.restoreAll();
    }
  }
});

test('hot water off sends nothing without a boost, and otherwise returns to Hive\'s current mode', async (t) => {
  const { homebridge, hive, writes } = await launchHeating(t);
  const water = byUuid(homebridge, 'hive-hotwater-hw-1').getService(hap.Service.Switch)
    .getCharacteristic(hap.Characteristic.On);
  // Turned off in the Hive app since the last poll.
  hive.getState.mock.mockImplementation(async () => ({ zones: [h.zone()], hotWater: [h.hotWater({ mode: 'OFF' })] }));
  await water.handleSetRequest(false);
  assert.deepEqual(writes, []);

  hive.getState.mock.mockImplementation(async () => (
    { zones: [h.zone()], hotWater: [h.hotWater({ mode: 'MANUAL', boosting: true })] }));
  await water.handleSetRequest(false);
  assert.deepEqual(writes, [{ mode: 'MANUAL' }]);
});

// ---- Readings ---------------------------------------------------------------

test('a missing temperature is No Response, and later the last real reading', async (t) => {
  let reading = {};
  stubHive({
    getState: async () => ({
      zones: [h.zone({ currentTemperature: undefined, targetTemperature: undefined, ...reading })],
      hotWater: [h.hotWater()],
    }),
  });
  const { platform, homebridge } = launch(t, { stored: { refreshToken: 'stored' } });
  await h.until(discovered(homebridge));
  const temperature = characteristic(heatingAccessory(homebridge), hap.Characteristic.CurrentTemperature);
  await assert.rejects(temperature.handleGetRequest(), (status) => status === COMMUNICATION_FAILURE);

  reading = { currentTemperature: 18.5, targetTemperature: 21 };
  await platform.pollOnce();
  reading = {};
  await platform.pollOnce();

  assert.equal(await temperature.handleGetRequest(), 18.5);
  assert.equal(
    await characteristic(heatingAccessory(homebridge), hap.Characteristic.TargetTemperature).handleGetRequest(),
    21,
  );
});

test('a colour bulb showing white is drawn white, not in its last colour', async (t) => {
  const { homebridge } = await launchDevices(t, {
    lights: [light({ colourMode: 'WHITE', colourTemperature: 2703, hue: 240, saturation: 100 })],
  });
  const bulb = byUuid(homebridge, 'hive-light-light-1').getService(hap.Service.Lightbulb);
  const white = hap.ColorUtils.colorTemperatureToHueAndSaturation(370);
  const { Hue, Saturation } = hap.Characteristic;

  assert.deepEqual([bulb.getCharacteristic(Hue).value, bulb.getCharacteristic(Saturation).value], [white.hue, white.saturation]);
  assert.equal(await bulb.getCharacteristic(Hue).handleGetRequest(), white.hue);
  assert.equal(await bulb.getCharacteristic(Saturation).handleGetRequest(), white.saturation);
});
