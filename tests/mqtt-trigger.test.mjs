import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createMqttScheduler, startMqttListener } from '../src/mqtt-trigger.mjs';

class Clock {
  time = 0;
  nextId = 1;
  timers = new Map();
  now = () => this.time;
  setTimer = (callback, delay) => {
    const id = this.nextId++;
    this.timers.set(id, { callback, at: this.time + delay });
    return id;
  };
  clearTimer = id => this.timers.delete(id);
  async advance(ms) {
    const end = this.time + ms;
    for (;;) {
      const due = [...this.timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!due || due[1].at > end) break;
      this.time = due[1].at;
      this.timers.delete(due[0]);
      due[1].callback();
      await this.flush();
    }
    this.time = end;
    await this.flush();
  }
  async flush() {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  }
}

function listenerFixture() {
  const clock = new Clock();
  const events = [];
  const clients = [];
  let options;
  const connect = settings => {
    options = settings;
    const client = new EventEmitter();
    client.subscribe = (topic, subscription, callback) => {
      client.topic = topic;
      client.subscription = subscription;
      client.acknowledge = callback;
    };
    client.end = () => { client.ended = true; client.emit('close'); };
    clients.push(client);
    return client;
  };
  const stop = startMqttListener({host:'printer',mqttPort:8883,accessCode:'secret',verifyTls:false}, {
    onConnection: value => events.push(['connection', value]),
    onState: value => events.push(['state', value]),
    onFinished: () => events.push(['finished']),
    log: stage => events.push(['log', stage]),
    connect, setTimer:clock.setTimer, clearTimer:clock.clearTimer,
  });
  const subscribe = client => {
    client.emit('connect');
    client.acknowledge(null, [{qos:0}]);
  };
  const message = (client, state, topic = 'device/one/report') =>
    client.emit('message', topic, Buffer.from(JSON.stringify({print:{gcode_state:state}})));
  return {clock, events, clients, stop, subscribe, message, get options() { return options; }};
}

test('listener subscribes securely and triggers only on active-to-terminal transitions', () => {
  const f = listenerFixture();
  const client = f.clients[0];
  assert.equal(f.options.username, 'bblp');
  assert.equal(f.options.maxVersion, 'TLSv1.2');
  assert.equal(f.options.rejectUnauthorized, false);
  assert.equal(f.options.reconnectPeriod, 0);
  f.subscribe(client);
  assert.equal(client.topic, 'device/+/report');
  f.message(client, 'FINISH');
  f.message(client, 'FINISH');
  f.message(client, 'RUNNING');
  client.emit('message', 'device/one/report', Buffer.from('{"print":{"temperature":200}}'));
  f.message(client, 'PAUSE');
  f.message(client, 'FINISH');
  f.message(client, 'FINISH');
  f.message(client, 'RUNNING', 'device/other/report');
  f.message(client, 'PREPARE');
  f.message(client, 'FAILED');
  client.emit('message', 'device/one/report', Buffer.from('{bad'));
  assert.equal(f.events.filter(event => event[0] === 'finished').length, 2);
  assert.ok(f.events.some(event => event[1] === 'mqtt_message_invalid'));
  assert.ok(f.events.some(event => event[1] === 'mqtt_unexpected_topic'));
  assert.equal(f.events.some(event => JSON.stringify(event).includes('secret')), false);
  f.stop();
});

test('disconnect backs off, resets previous state, and stop cancels reconnect', async () => {
  const f = listenerFixture();
  f.subscribe(f.clients[0]);
  f.message(f.clients[0], 'RUNNING');
  f.clients[0].emit('close');
  assert.deepEqual(f.events.at(-1), ['connection', false]);
  await f.clock.advance(4999);
  assert.equal(f.clients.length, 1);
  await f.clock.advance(1);
  f.clients[1].emit('close');
  await f.clock.advance(9999);
  assert.equal(f.clients.length, 2);
  await f.clock.advance(1);
  f.subscribe(f.clients[2]);
  f.message(f.clients[2], 'FINISH');
  assert.equal(f.events.filter(event => event[0] === 'finished').length, 0);
  f.clients[2].emit('close');
  f.stop();
  await f.clock.advance(300000);
  assert.equal(f.clients.length, 3);
});

test('rejected subscription and subscription timeout fall back to intervals', async () => {
  const f = listenerFixture();
  const client = f.clients[0];
  client.emit('connect');
  client.acknowledge(null, [{qos:128}]);
  assert.equal(client.ended, true);
  assert.ok(f.events.some(event => event[1] === 'subscription_failed' || event[1] === 'mqtt_error'));
  assert.ok(f.events.some(event => event[0] === 'connection' && event[1] === false));
  await f.clock.advance(5000);
  f.clients[1].emit('connect');
  await f.clock.advance(10000);
  assert.equal(f.clients[1].ended, true);
  f.stop();
});

function schedulerFixture(runSync = async () => {}) {
  const clock = new Clock();
  const logs = [];
  let calls = 0;
  const scheduler = createMqttScheduler({
    intervalSeconds: 30,
    delaySeconds: 60,
    runSync: () => { calls++; return runSync(); },
    log: stage => logs.push(stage),
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  });
  scheduler.start();
  return {clock, logs, scheduler, get calls() { return calls; }};
}

test('known active printing skips startup and interval cycles, then waits after completion', async () => {
  const f = schedulerFixture();
  f.scheduler.connectionChanged(true);
  f.scheduler.stateChanged('RUNNING');
  await f.clock.advance(90000);
  assert.equal(f.calls, 0);
  assert.ok(f.logs.includes('sync_skipped_printing'));
  f.scheduler.printFinished();
  f.scheduler.stateChanged('FINISH');
  await f.clock.advance(59999);
  assert.equal(f.calls, 0);
  await f.clock.advance(1);
  assert.equal(f.calls, 1);
  await f.clock.advance(30000);
  assert.equal(f.calls, 2);
  await f.scheduler.stop();
});

test('unknown initial state times out and disconnected MQTT uses interval fallback', async () => {
  const f = schedulerFixture();
  f.scheduler.connectionChanged(true);
  await f.clock.advance(9999);
  assert.equal(f.calls, 0);
  await f.clock.advance(1);
  assert.equal(f.calls, 1);
  assert.ok(f.logs.includes('mqtt_state_unavailable'));
  f.scheduler.stateChanged('RUNNING');
  await f.clock.advance(30000);
  assert.equal(f.calls, 1);
  f.scheduler.connectionChanged(false);
  await f.clock.advance(30000);
  assert.equal(f.calls, 2);
  await f.scheduler.stop();
});

test('an event during a sync is coalesced and never overlaps, including shutdown', async () => {
  let release;
  const f = schedulerFixture(() => new Promise(resolve => { release = resolve; }));
  f.scheduler.connectionChanged(false);
  await f.clock.flush();
  assert.equal(f.calls, 1);
  f.scheduler.printFinished();
  f.scheduler.printFinished();
  await f.clock.advance(60000);
  assert.equal(f.calls, 1);
  release();
  await f.clock.flush();
  await f.clock.advance(0);
  assert.equal(f.calls, 2);
  let stopped = false;
  const stopping = f.scheduler.stop().then(() => { stopped = true; });
  await f.clock.flush();
  assert.equal(stopped, false);
  release();
  await stopping;
  await f.clock.advance(300000);
  assert.equal(f.calls, 2);
});

test('a new active print defers an already scheduled finish event', async () => {
  const f = schedulerFixture();
  f.scheduler.connectionChanged(true);
  f.scheduler.stateChanged('IDLE');
  await f.clock.flush();
  f.scheduler.printFinished();
  f.scheduler.stateChanged('RUNNING');
  await f.clock.advance(90000);
  assert.equal(f.calls, 1);
  f.scheduler.printFinished();
  f.scheduler.stateChanged('FINISH');
  await f.clock.advance(59999);
  assert.equal(f.calls, 1);
  await f.clock.advance(1);
  assert.equal(f.calls, 2);
  await f.scheduler.stop();
});

test('listener and scheduler honor the delay when a print finishes at a scheduled interval', async () => {
  const clock = new Clock();
  let calls = 0;
  const scheduler = createMqttScheduler({
    intervalSeconds: 30, delaySeconds: 60,
    runSync: async () => { calls++; }, log: () => {},
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  });
  const client = new EventEmitter();
  client.subscribe = (_topic, _options, callback) => callback(null, [{qos:0}]);
  client.end = () => client.emit('close');
  const stop = startMqttListener({host:'printer',mqttPort:8883,accessCode:'secret',verifyTls:false}, {
    onConnection: value => scheduler.connectionChanged(value),
    onState: value => scheduler.stateChanged(value),
    onFinished: () => scheduler.printFinished(),
    log: () => {}, connect: () => client, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  });
  scheduler.start();
  client.emit('connect');
  const send = state => client.emit('message', 'device/one/report', Buffer.from(JSON.stringify({print:{gcode_state:state}})));
  send('RUNNING');
  await clock.advance(30000);
  send('FINISH');
  await clock.advance(59999);
  assert.equal(calls, 0);
  await clock.advance(1);
  assert.equal(calls, 1);
  stop();
  await scheduler.stop();
});
