import mqtt from 'mqtt';

const activeStates = new Set(['PREPARE', 'SLICING', 'RUNNING', 'PAUSE']);
const terminalStates = new Set(['FINISH', 'FAILED']);
const knownStates = new Set([...activeStates, ...terminalStates, 'IDLE']);

export function isPrinting(state) {
  return activeStates.has(state);
}

export function startMqttListener(config, {
  onConnection, onState, onFinished, log, connect = mqtt.connect,
  setTimer = setTimeout, clearTimer = clearTimeout,
}) {
  let client;
  let reconnectTimer;
  let subscriptionTimer;
  let stopped = false;
  let connected = false;
  let previousState;
  let selectedTopic;
  let retryDelay = 5000;

  function scheduleReconnect() {
    if (stopped || reconnectTimer) return;
    const delay = retryDelay;
    retryDelay = Math.min(retryDelay * 2, 300000);
    reconnectTimer = setTimer(() => {
      reconnectTimer = undefined;
      open();
    }, delay);
  }

  function open() {
    client = connect({
      protocol: 'mqtts',
      host: config.host,
      port: config.mqttPort,
      username: 'bblp',
      password: config.accessCode,
      minVersion: 'TLSv1.2',
      maxVersion: 'TLSv1.2',
      rejectUnauthorized: config.verifyTls,
      reconnectPeriod: 0,
      connectTimeout: 10000,
    });
    const current = client;
    current.on('error', error => {
      log('mqtt_error', { reason: error.code || error.name });
    });
    current.on('connect', () => {
      subscriptionTimer = setTimer(() => {
        log('mqtt_error', { reason: 'subscription_timeout' });
        current.end(true);
      }, 10000);
      current.subscribe('device/+/report', { qos: 0 }, (error, granted) => {
        clearTimer(subscriptionTimer);
        subscriptionTimer = undefined;
        if (stopped || current !== client) return;
        if (error || !granted?.length || granted.some(item => item.qos >= 128)) {
          log('mqtt_error', { reason: 'subscription_failed' });
          current.end(true);
          return;
        }
        connected = true;
        retryDelay = 5000;
        log('mqtt_connected');
        onConnection(true);
      });
    });
    current.on('message', (topic, payload) => {
      if (!connected || stopped) return;
      let state;
      try {
        state = JSON.parse(payload.toString()).print?.gcode_state;
      } catch {
        log('mqtt_message_invalid');
        return;
      }
      if (state === undefined) return;
      if (!knownStates.has(state)) {
        log('mqtt_state_unknown');
        return;
      }
      if (selectedTopic && selectedTopic !== topic) {
        log('mqtt_unexpected_topic');
        return;
      }
      selectedTopic = topic;
      const previous = previousState;
      previousState = state;
      if (isPrinting(previous) && terminalStates.has(state)) {
        log('print_finished', { state });
        onFinished();
      }
      onState(state);
    });
    current.on('close', () => {
      clearTimer(subscriptionTimer);
      subscriptionTimer = undefined;
      if (stopped || current !== client) return;
      connected = false;
      previousState = undefined;
      log('mqtt_disconnected', { fallback: 'interval' });
      onConnection(false);
      scheduleReconnect();
    });
  }

  open();
  return () => {
    stopped = true;
    clearTimer(reconnectTimer);
    clearTimer(subscriptionTimer);
    client.end(true);
  };
}

export function createMqttScheduler({
  intervalSeconds, delaySeconds, runSync, log,
  now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
}) {
  let nextInterval = now();
  let startupDeadline = now() + 10000;
  let eventAt;
  let printerState;
  let connected = false;
  let running = false;
  let runningPromise;
  let stopped = false;
  let timer;

  function arm() {
    clearTimer(timer);
    timer = undefined;
    if (stopped || running) return;
    const time = now();
    if (startupDeadline !== undefined) {
      if (time < startupDeadline) {
        timer = setTimer(arm, startupDeadline - time);
        return;
      }
      startupDeadline = undefined;
      log('mqtt_state_unavailable', { fallback: 'interval' });
    }

    if (connected && isPrinting(printerState)) {
      if (nextInterval <= time) {
        log('sync_skipped_printing');
        nextInterval = time + intervalSeconds * 1000;
      }
      timer = setTimer(arm, Math.min(2147483647, Math.max(0, nextInterval - time)));
      return;
    }

    const due = eventAt === undefined ? nextInterval : eventAt;
    if (due > time) {
      timer = setTimer(arm, Math.min(2147483647, due - time));
      return;
    }
    if (eventAt !== undefined && eventAt <= time) eventAt = undefined;
    running = true;
    runningPromise = Promise.resolve().then(runSync).catch(error => {
      log('sync_cycle_failed', { error: error.message });
    }).finally(() => {
      running = false;
      nextInterval = now() + intervalSeconds * 1000;
      arm();
    });
  }

  return {
    start() { arm(); },
    connectionChanged(value) {
      connected = value;
      printerState = undefined;
      if (!value) startupDeadline = undefined;
      arm();
    },
    stateChanged(state) {
      printerState = state;
      startupDeadline = undefined;
      arm();
    },
    printFinished() {
      eventAt = now() + delaySeconds * 1000;
      arm();
    },
    stop() {
      stopped = true;
      clearTimer(timer);
      return runningPromise || Promise.resolve();
    },
  };
}
