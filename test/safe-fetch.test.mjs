import assert from 'node:assert/strict';
import dns from 'node:dns';
import http from 'node:http';
import { after, before, mock, test } from 'node:test';
import {
  assertAllowedUrl,
  BlockedUrlError,
  fetchPublic,
  isPublicAddress,
  publicLookup,
} from '../build/safe-fetch.js';

// Stands in for an internal service. `hits` shows whether anything reached it.
let hits = 0;
let port;
const internal = http.createServer((_req, res) => {
  hits++;
  res.end('internal secret');
});
before(async () => {
  await new Promise((resolve) => internal.listen(0, '127.0.0.1', resolve));
  port = internal.address().port;
});
after(() => internal.close());

// A minimal client that honours the agent it is given, as axios does.
const get = (url, { httpAgent }) =>
  new Promise((resolve, reject) => {
    http
      .get(url, { agent: httpAgent }, (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, data }));
      })
      .on('error', reject);
  });

test('tells public addresses from non-public ones', () => {
  for (const ip of [
    '0.0.0.0', '10.0.0.1', '10.1.2.3', '100.100.100.200', '127.0.0.1', '127.9.9.9',
    '168.63.129.16', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.168.1.1',
    '224.0.0.1', '255.255.255.255', '::', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1',
    '64:ff9b::7f00:1', '2002:7f00:1::', 'fc00::1', 'fd00:ec2::254', 'fd12::1',
    'fe80::1', 'fe80::1%eth0', 'ff02::1', 'not an ip',
  ]) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
  for (const ip of [
    '8.8.8.8', '142.250.70.14', '172.15.0.1', '172.32.0.1', '192.167.1.1',
    '2606:4700:4700::1111', '2404:6800:4006:80f::200e',
  ]) {
    assert.equal(isPublicAddress(ip), true, ip);
  }
});

test('refuses internal URLs, however the address is written', () => {
  for (const url of [
    'http://127.0.0.1/', 'http://2130706433/', 'http://0x7f.1/', 'http://0177.0.0.1/',
    'http://127.0.0.1./', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/',
    'http://169.254.169.254/latest/meta-data/', 'http://user@192.168.1.1/',
    'file:///etc/passwd', 'data:text/html,hi', 'ftp://example.com/', 'nonsense',
  ]) {
    assert.throws(() => assertAllowedUrl(url), BlockedUrlError, url);
  }
  assert.equal(assertAllowedUrl('https://example.com/a').href, 'https://example.com/a');
});

test('does not connect to a loopback address or to a name that resolves to one', async () => {
  // Without the guard the same client does reach it.
  assert.equal((await get(`http://127.0.0.1:${port}/`, {})).data, 'internal secret');
  hits = 0;
  for (const host of ['127.0.0.1', '[::1]', 'localhost']) {
    await assert.rejects(fetchPublic(`http://${host}:${port}/`, get), BlockedUrlError, host);
  }
  assert.equal(hits, 0);
});

test('checks the address at connect time, so DNS rebinding does not help', async (t) => {
  hits = 0;
  t.mock.method(dns, 'lookup', (_host, _options, callback) =>
    callback(null, [{ address: '127.0.0.1', family: 4 }])
  );
  await assert.rejects(fetchPublic(`http://rebind.example:${port}/`, get), BlockedUrlError);
  assert.equal(hits, 0);
});

test('hands the socket only the public addresses of a mixed answer', (t) => {
  t.mock.method(dns, 'lookup', (_host, _options, callback) =>
    callback(null, [
      { address: '10.0.0.1', family: 4 },
      { address: '8.8.8.8', family: 4 },
    ])
  );
  const all = mock.fn();
  publicLookup('mixed.example', { all: true }, all);
  assert.deepEqual(all.mock.calls[0].arguments, [null, [{ address: '8.8.8.8', family: 4 }]]);
  const one = mock.fn();
  publicLookup('mixed.example', {}, one);
  assert.deepEqual(one.mock.calls[0].arguments, [null, '8.8.8.8', 4]);
});

test('follows public redirects and refuses internal ones', async () => {
  const pages = {
    'http://a.example/': { status: 301, headers: { location: 'https://a.example/new' } },
    'https://a.example/new': { status: 302, headers: { location: '/final' } },
    'https://a.example/final': { status: 200, headers: {}, data: 'ok' },
    'http://evil.example/': { status: 302, headers: { location: 'http://169.254.169.254/' } },
    'http://loop.example/': { status: 302, headers: { location: '/' } },
  };
  const seen = [];
  const fake = async (url) => (seen.push(url), pages[url]);
  assert.equal((await fetchPublic('http://a.example/', fake)).data, 'ok');
  await assert.rejects(fetchPublic('http://evil.example/', fake), BlockedUrlError);
  await assert.rejects(fetchPublic('http://loop.example/', fake), /Too many redirects/);
  assert.ok(!seen.some((url) => url.includes('169.254')));
});

test('behind a proxy, leaves the agents out but still refuses internal names', async () => {
  const fake = mock.fn(async () => ({ status: 200, headers: {} }));
  await assert.rejects(fetchPublic('http://localhost/', fake, { viaProxy: true }), BlockedUrlError);
  assert.equal(fake.mock.callCount(), 0);
  await fetchPublic('http://8.8.8.8/', fake, { viaProxy: true });
  assert.equal(fake.mock.calls[0].arguments[1].httpAgent, undefined);
});
