#!/usr/bin/env node
/**
 * Deep Connect — same-account discovery check.
 *
 * Starts a tiny local stand-in for ntfy.sh (POST publishes, streaming GET
 * /<topic>/json subscribes), then lets two AccountDiscovery instances with the
 * SAME account-derived key find each other. A third instance with the wrong key
 * must receive nothing. No external network is touched.
 *
 * Usage: node tools/discovery-check.mjs
 */
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { AccountDiscovery, rankStationCandidates } from '../plugin/host/discovery.js';
import { PROTOCOL_VERSION } from '../plugin/host/crypto.js';
import { PLUGIN_VERSION } from '../plugin/host/version.js';

const failures = [];
const check = (condition, label) => {
  if (condition) console.log(`  ok   ${label}`);
  else {
    failures.push(label);
    console.log(`  FAIL ${label}`);
  }
};

const subscribers = new Map();
const server = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://localhost');
  const topic = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
  if (request.method === 'GET' && topic.endsWith('/json')) {
    const name = topic.slice(0, -5);
    response.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-cache' });
    response.write(`${JSON.stringify({ event: 'open', topic: name })}\n`);
    if (!subscribers.has(name)) subscribers.set(name, new Set());
    subscribers.get(name).add(response);
    request.on('close', () => subscribers.get(name)?.delete(response));
    return;
  }
  if (request.method === 'POST') {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const line = `${JSON.stringify({ event: 'message', topic, time: Math.floor(Date.now() / 1000), message: body })}\n`;
      for (const client of subscribers.get(topic) ?? []) client.write(line);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"ok":true}');
    });
    return;
  }
  response.writeHead(404);
  response.end();
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
const endpoint = `http://127.0.0.1:${address.port}`;
console.log(`fake discovery on ${endpoint}`);

const key = new Uint8Array(randomBytes(32));
const channel = randomBytes(32).toString('hex');
const received = new Map();
const make = (deviceId, options = {}) => new AccountDiscovery({
  endpoint,
  channel,
  key: options.key ?? key,
  deviceId,
  version: options.version ?? PLUGIN_VERSION,
  protocol: options.protocol ?? PROTOCOL_VERSION,
  getPresence: () => ({
    deviceId,
    name: `测试机 ${deviceId}`,
    model: 'MacBook Air · Apple M2',
    platform: 'macOS 26.2',
    addedAt: 1_700_000_000_000,
    canHost: options.canHost !== false,
    station: options.station ?? { url: 'https://station.example.com', token: 'station-token', public: true, startedAt: 1_700_000_000_000 },
    allowRemote: true,
  }),
  onPresence: (presence) => {
    if (!received.has(deviceId)) received.set(deviceId, new Map());
    received.get(deviceId).set(presence.deviceId, presence);
  },
  log: (level, message) => console.log(`  [${deviceId}] ${level} ${message}`),
});

const until = async (predicate, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return false;
};

const a = make('dev-a');
const b = make('dev-b');
a.start();
b.start();
const connected = await until(() => a.connected && b.connected);
check(connected, 'both discovery clients subscribe to the account topic');
check(a.topic === b.topic && a.topic.includes('p4') && !a.topic.includes(PLUGIN_VERSION.replace(/\./g, '-')), 'same account + same protocol derives the same topic, independent of the plugin version string');

a.refresh();
b.refresh();
const exchanged = await until(() => received.get('dev-a')?.has('dev-b') && received.get('dev-b')?.has('dev-a'));
check(exchanged, 'same-account devices exchange encrypted presences');
const fromB = received.get('dev-a')?.get('dev-b');
check(fromB?.name === '测试机 dev-b' && fromB?.model === 'MacBook Air · Apple M2', 'the presence carries name and device model');
check(fromB?.station?.url === 'https://station.example.com' && fromB?.station?.token === 'station-token', 'the presence carries the relay station offer');
check(fromB?.canHost === true && fromB?.allowRemote === true, 'the presence carries host and remote-assistance capability');
check(fromB?.v === PLUGIN_VERSION && fromB?.proto === PROTOCOL_VERSION, 'the presence is stamped with the exact plugin/protocol version');

const wrongKey = make('dev-c', { key: new Uint8Array(randomBytes(32)) });
wrongKey.start();
await until(() => wrongKey.connected);
await new Promise((resolve) => setTimeout(resolve, 400));
a.refresh();
b.refresh();
await new Promise((resolve) => setTimeout(resolve, 600));
check(!received.get('dev-a')?.has('dev-c'), 'a device with a different key cannot open presences');
check(!received.get('dev-c')?.has('dev-a'), 'a wrong-key device receives no readable presence');

// Relay election: a public station beats any LAN station (so remote devices can
// join); among equals the oldest station wins.
const ranked = rankStationCandidates([
  { deviceId: 'lan-old', station: { url: 'http://172.20.10.12:50701', token: 't', public: false, startedAt: 100 } },
  { deviceId: 'pub-new', station: { url: 'https://new.trycloudflare.com', token: 't', public: true, startedAt: 200 } },
  { deviceId: 'pub-old', station: { url: 'https://old.trycloudflare.com', token: 't', public: true, startedAt: 150 } },
  { deviceId: 'no-station', station: null },
]);
check(ranked.map((entry) => entry.deviceId).join(',') === 'pub-old,pub-new,lan-old', 'relay election prefers public stations, then the oldest, and skips devices with no station');

// A different plugin build that speaks the same protocol belongs to the same room:
// the promise is "same DeepSeek account + plugin installed", not "identical version".
const otherBuild = make('dev-d', { version: '5.4.0' });
otherBuild.start();
await until(() => otherBuild.connected);
await new Promise((resolve) => setTimeout(resolve, 300));
check(otherBuild.topic === a.topic, 'another build on the same protocol subscribes to the same account topic');
a.refresh();
b.refresh();
otherBuild.refresh();
const crossVersion = await until(() => received.get('dev-a')?.has('dev-d') && received.get('dev-d')?.has('dev-a'));
check(crossVersion, 'same-account devices on different plugin versions but the same protocol pair');

// A different wire protocol cannot be in the same room even with the same account.
const otherProtocol = make('dev-e', { protocol: 3 });
otherProtocol.start();
await until(() => otherProtocol.connected);
await new Promise((resolve) => setTimeout(resolve, 300));
check(otherProtocol.topic !== a.topic, 'a different protocol subscribes to a different topic');
check(!received.get('dev-a')?.has('dev-e'), 'different protocols never pair');

a.stop();
b.stop();
wrongKey.stop();
otherBuild.stop();
otherProtocol.stop();
const closing = new Promise((resolve) => server.close(resolve));
server.closeAllConnections?.();
await closing;

if (failures.length > 0) {
  console.log(`\n${failures.length} FAILED:`);
  for (const label of failures) console.log(`  - ${label}`);
  process.exit(1);
}
console.log('\nall Deep Connect discovery checks passed');
