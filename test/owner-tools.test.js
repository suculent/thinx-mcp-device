import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { ownerDeviceView, ThinxDeviceClient } from "../src/thinx-device-client.js";

function tempPath(name) {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "thinx-mcp-owner-")), name);
}

// Keep tests hermetic: never read the developer's git-ignored secrets overlay.
process.env.THINX_LOCAL_CONFIG_PATH = tempPath("absent.local.json");

// Identifier-shaped fixtures are built at runtime.
const hex = (n, c) => c.repeat(n);
const OWNER = hex(64, "b");
const TARGET = [hex(8, "1"), hex(4, "2"), hex(4, "3"), hex(4, "4"), hex(12, "5")].join("-");
const OPTS = {
  apiKey: hex(64, "a"),
  ownerId: OWNER,
  ownerToken: "owner-jwt-token-1234567890",
  apiUrl: "https://console.thinx.cloud",
  mac: "5CCF7F123456"
};

function mockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || "GET", headers: init.headers || {}, body: init.body });
    const route = routes[`${init.method || "GET"} ${url}`];
    if (!route) return { ok: false, status: 404, text: async () => "{}" };
    return { ok: route.ok !== false, status: route.status || 200, text: async () => route.text };
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

const RECORD = {
  udid: TARGET,
  alias: "board-2",
  owner: OWNER,
  mac: "B8:00:00:00:00:01",
  status: "checked_in",
  lastupdate: "2026-12-09T10:50:00.000Z",
  firmware: "sim_cam",
  version: "0.1.0",
  platform: "esp-idf:esp32s3",
  rssi: -65,
  lat: 50.1,
  lon: 14.4
};

test("owner device view keeps the whitelist, drops MAC/owner and hides location by default", () => {
  const view = ownerDeviceView(RECORD);
  assert.equal(view.status, "checked_in");
  assert.equal(view.rssi, -65);
  assert.equal(view.has_location, true);
  assert.equal(view.mac, undefined);
  assert.equal(view.owner, undefined);
  assert.equal(view.lat, undefined);
  const withLoc = ownerDeviceView(RECORD, { includeLocation: true });
  assert.equal(withLoc.lat, 50.1);
  assert.equal(ownerDeviceView({ lat: null, lon: null }).has_location, false);
});

test("owner device status uses POST /api/v2/device with the owner token", async () => {
  const fetchImpl = mockFetch({
    "POST https://console.thinx.cloud/api/v2/device": { text: JSON.stringify({ success: true, response: RECORD }) }
  });
  const client = new ThinxDeviceClient({ ...OPTS, statePath: tempPath("state.json"), fetch: fetchImpl });
  const view = await client.getOwnerDeviceStatus({ udid: TARGET });
  assert.equal(view.udid, TARGET);
  assert.equal(view.firmware, "sim_cam");
  assert.equal(view.mac, undefined);
  assert.equal(JSON.parse(fetchImpl.calls[0].body).udid, TARGET);
  assert.equal(fetchImpl.calls[0].headers.Authorization, "Bearer owner-jwt-token-1234567890");
});

test("owner device status rejects a udid that could change the topic or route", async () => {
  const client = new ThinxDeviceClient({ ...OPTS, statePath: tempPath("state.json"), fetch: mockFetch({}) });
  await assert.rejects(() => client.getOwnerDeviceStatus({ udid: "../x" }), /udid must be/);
  await assert.rejects(() => client.publishToDevice({ udid: `${TARGET}/#`, message: "x" }), /udid must be/);
});

test("owner device list accepts the wrapped and plain list shapes", async () => {
  for (const body of [{ success: true, response: { devices: [RECORD] } }, { devices: [RECORD] }, [RECORD]]) {
    const fetchImpl = mockFetch({ "GET https://console.thinx.cloud/api/v2/device": { text: JSON.stringify(body) } });
    const client = new ThinxDeviceClient({ ...OPTS, statePath: tempPath("state.json"), fetch: fetchImpl });
    const result = await client.listOwnerDevices();
    assert.equal(result.count, 1);
    assert.equal(result.devices[0].mac, undefined);
    assert.equal(result.devices[0].lat, undefined);
  }
});

function fakeMqtt({ fail = false } = {}) {
  const clients = [];
  const connect = (url, options) => {
    const client = new EventEmitter();
    client.url = url;
    client.options = options;
    client.published = [];
    client.ended = false;
    client.publish = (topic, payload, opts, callback) => {
      client.published.push({ topic, payload, opts });
      setImmediate(() => callback(null));
    };
    client.end = () => {
      client.ended = true;
    };
    clients.push(client);
    setImmediate(() => client.emit(fail ? "error" : "connect", fail ? new Error("Not authorized") : undefined));
    return client;
  };
  connect.clients = clients;
  return connect;
}

test("owner publish uses its own client id, no will, the target channel and ends the session", async () => {
  const mqttConnect = fakeMqtt();
  const client = new ThinxDeviceClient({ ...OPTS, statePath: tempPath("state.json"), mqttConnect });
  const result = await client.publishToDevice({ udid: TARGET, message: { probe: 1 }, retain: true });
  const [mq] = mqttConnect.clients;
  assert.equal(mq.options.username, TARGET);
  assert.equal(mq.options.password, OPTS.apiKey);
  assert.match(mq.options.clientId, /^thinx-mcp-owner-[0-9a-f]{8}$/);
  assert.notEqual(mq.options.clientId, OPTS.mac);
  assert.equal(mq.options.will, undefined);
  assert.deepEqual(mq.published, [{ topic: `/${OWNER}/${TARGET}`, payload: '{"probe":1}', opts: { qos: 1, retain: true } }]);
  assert.equal(mq.ended, true);
  assert.equal(result.retain, true);
  assert.equal(result.cleared, false);
});

test("owner publish clear sends an empty retained payload", async () => {
  const mqttConnect = fakeMqtt();
  const client = new ThinxDeviceClient({ ...OPTS, statePath: tempPath("state.json"), mqttConnect });
  const result = await client.publishToDevice({ udid: TARGET, clear: true });
  assert.deepEqual(mqttConnect.clients[0].published[0].opts, { qos: 1, retain: true });
  assert.equal(mqttConnect.clients[0].published[0].payload, "");
  assert.equal(result.cleared, true);
});

test("owner publish needs a message unless clearing, and reports a refused connect", async () => {
  const client = new ThinxDeviceClient({ ...OPTS, statePath: tempPath("state.json"), mqttConnect: fakeMqtt() });
  await assert.rejects(() => client.publishToDevice({ udid: TARGET }), /Pass a message/);
  const refused = new ThinxDeviceClient({ ...OPTS, statePath: tempPath("s2.json"), mqttConnect: fakeMqtt({ fail: true }) });
  await assert.rejects(() => refused.publishToDevice({ udid: TARGET, message: "x" }), /Not authorized/);
});
