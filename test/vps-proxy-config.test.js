'use strict';
/**
 * vps-proxy-config.test.js — deploy/proxy/setup-vps.sh.
 *
 * The script as first written could never have worked, proven by running it
 * against a real ubuntu:24.04 container on 2026-09-11:
 *
 *   [emerg] unknown directive "stream" in /etc/nginx/conf.d/pool-stream.conf:1
 *
 * Two independent faults, either one fatal:
 *
 *   1. Ubuntu's nginx.conf includes conf.d/ from INSIDE the http{} block
 *      (line 59 of 61, between `http {` and its closing brace). `stream` is a
 *      top-level context, so it is illegal there.
 *   2. Ubuntu builds stream as a DYNAMIC module (--with-stream=dynamic) and a
 *      plain `apt install nginx` does not load it. That is why the error says
 *      "unknown directive" rather than "not allowed here" — the module was not
 *      merely misplaced, it was absent. `libnginx-mod-stream` supplies
 *      /etc/nginx/modules-enabled/50-mod-stream.conf.
 *
 * The corrected layout was verified in the same container: nginx -t clean, and
 * real bytes proxied from a listener through :3333 to a backend.
 *
 * These are source assertions rather than a container run, matching the other
 * deploy-artifact tests in this repo — the container is the one-off oracle,
 * this is the regression net.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '..', 'deploy', 'proxy', 'setup-vps.sh');
const script = () => fs.readFileSync(SCRIPT, 'utf8');

test('installs the dynamic stream module, not just nginx', () => {
  assert.match(script(), /libnginx-mod-stream/,
    'Ubuntu builds stream as --with-stream=dynamic; without this package ' +
    'every stream directive is an "unknown directive" error');
});

test('never writes a stream block into conf.d', () => {
  const src = script();
  const confdWrite = /conf\.d\/[^\s]*\.conf/.test(src);
  if (!confdWrite) return; // nothing written there at all is fine

  assert.fail(
    'conf.d/ is included from inside http{} on Debian/Ubuntu, so a stream ' +
    'block there is illegal — write the server block to a top-level include',
  );
});

test('the server block goes in a directory included at top level', () => {
  const src = script();

  assert.match(src, /STREAM_DIR=\S*stream\.d\b/,
    'expected a dedicated stream.d directory for the server block');
  assert.match(src, /"\$STREAM_DIR\/[\w-]+\.conf"/,
    'the server block must be written into that directory');
  // written with printf %s + "$STREAM_DIR", so match the block shape rather
  // than the interpolated path
  assert.match(src, /printf\s+'[^']*stream \{[^']*include %s[^']*'\s+"\$STREAM_DIR"/,
    'nginx.conf needs a TOP-LEVEL stream{} including that directory');
});

// The server block must NOT wrap itself in stream{} — it is included from one,
// and a nested stream{} is a syntax error. Easy to reintroduce by copying the
// original file back in.
test('the included server block is not itself wrapped in stream{}', () => {
  const heredoc = /cat > "\$STREAM_DIR\/[\w-]+\.conf" <<EOF\n([\s\S]*?)\nEOF/.exec(script());

  assert.ok(heredoc, 'server-block heredoc not found');
  assert.doesNotMatch(heredoc[1], /^\s*stream\s*\{/m,
    'this file is included FROM a stream{} block; wrapping it nests them');
});

// Re-running a provisioning script is normal (a re-provision, a retry after a
// half-finished run). Appending the stream{} block unguarded would nest a
// second one on the second run, which nginx rejects outright.
test('appending the stream block to nginx.conf is idempotent', () => {
  const src = script();

  assert.match(src, /grep\s+-q[^\n]*stream\.d[^\n]*nginx\.conf/,
    'must check nginx.conf for an existing include before appending');
});

// PROXY protocol rewrites what the edge sees as the client address. With the
// K7 still connecting straight to the LAN edge, turning it on would break the
// local miner, because the edge would then demand a PROXY header from everyone.
test('PROXY protocol stays disabled by default', () => {
  const src = script();
  const active = src.split('\n').filter(l =>
    /proxy_protocol\s+on/.test(l) && !/^\s*#/.test(l.trim()));

  assert.deepStrictEqual(active, [],
    'proxy_protocol must remain commented out while the K7 mines to the LAN edge');
});

test('verifies its own config before restarting nginx', () => {
  assert.match(script(), /nginx -t/,
    'a bad config must fail the script, not take the proxy down on restart');
});
