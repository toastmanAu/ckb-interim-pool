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

// ── nginx CVE floor (NGINX2Root, 18-19 Nov 2026) ─────────────────────────────
// Ubuntu backports fixes onto 1.24/1.18, so `nginx -v` never moves; only the
// Debian revision does. Fixed revisions were read from Canonical's own
// changelog.Debian inside clean ubuntu:24.04 / ubuntu:22.04 containers on
// 2026-12-03. The FIRST notice (USN-9159-1, noble 7.20 / jammy 14.23) missed
// CVE-2026-123640 (stream ssl_preread) — the floor is the second revision.
const NOBLE_FLOOR = '1.24.0-2ubuntu7.21';
const JAMMY_FLOOR = '1.18.0-6ubuntu14.24';

test('pins the patched revision floor for each supported release', () => {
  const src = script();
  assert.match(src, new RegExp(`noble\\)\\s*MIN_NGINX=${NOBLE_FLOOR.replace(/\./g, '\\.')}`),
    `noble must require >= ${NOBLE_FLOOR} (7.20 still lacks CVE-2026-123640)`);
  assert.match(src, new RegExp(`jammy\\)\\s*MIN_NGINX=${JAMMY_FLOOR.replace(/\./g, '\\.')}`),
    `jammy must require >= ${JAMMY_FLOOR}`);
});

test('compares Debian revisions with dpkg, not the upstream version string', () => {
  const src = script();
  assert.match(src, /dpkg --compare-versions\s+"\$\w+"\s+ge\s+"\$MIN_NGINX"/,
    'nginx -v prints 1.24.0 before AND after the fix; only dpkg ordering sees it');
  assert.doesNotMatch(src, /nginx -v[^\n]*(grep|compare)/,
    'gating on nginx -v cannot distinguish patched from unpatched builds');
});

test('gates both the nginx binary package and the stream module', () => {
  const src = script();
  assert.match(src, /dpkg-query -S "\$\(command -v nginx\)"/,
    'resolve the package that owns the binary (nginx on noble, nginx-core on jammy)');
  assert.match(src, /check_floor\s+libnginx-mod-stream/,
    'the stream module is the code path this proxy actually runs');
});

test('refuses an unknown release instead of guessing a floor', () => {
  const src = script();
  assert.match(src, /\*\)\s*MIN_NGINX="\$\{NGINX_MIN_VERSION:-\}"/,
    'unknown codenames take only an explicit operator-supplied floor');
  assert.match(src, /\[\[ -n "\$MIN_NGINX" \]\] \|\| \{[\s\S]*?\n\s*exit 1\n\}/,
    'with no floor known, the script must stop, not proceed unchecked');
});

// Ordering matters: a vulnerable nginx must never start listening, and with
// set -e the gate has to run before the restart to prevent that.
test('the CVE gate runs before nginx is (re)started', () => {
  const src = script();
  const gate = src.indexOf('check_floor libnginx-mod-stream');
  const restart = src.indexOf('systemctl restart nginx');
  assert.ok(gate > 0 && restart > 0 && gate < restart,
    'version gate must precede systemctl restart nginx');
});

// The proxy is stream-only. Ubuntu enables a default http site on :80, which
// puts the http/http2 code — where the critical NGINX2Root bugs live — on the
// public internet for no reason.
test('removes the default http site: the proxy exposes stream only', () => {
  assert.match(script(), /rm -f \/etc\/nginx\/sites-enabled\/default/,
    'a stream proxy has no business listening for HTTP on :80');
});

test('keeps future nginx security fixes flowing', () => {
  assert.match(script(), /unattended-upgrades/,
    'the next nginx USN must land without someone remembering to log in');
});

// Verified against a real VPS shape, not a container: Debian's postinst starts
// nginx (default :80 site) during apt-get install — BEFORE the CVE gate. On a
// lagging mirror the gate would refuse while a vulnerable nginx kept serving.
test('nginx cannot start during install, before the CVE gate has run', () => {
  const src = script();
  const policy = src.indexOf("printf '#!/bin/sh\\nexit 101\\n' > \"$POLICY_RC\"");
  const install = src.indexOf('apt-get install -y -qq');
  assert.ok(policy > 0 && policy < install,
    'policy-rc.d (exit 101) must be in place before apt-get install');
});

test('only removes a policy-rc.d it created itself', () => {
  const src = script();
  assert.doesNotMatch(src, /^\s*rm -f "\$POLICY_RC"\s*;?\s*trap - EXIT/m,
    'an unconditional rm would delete the host\'s own policy-rc.d');
  assert.match(src, /if \(\( OWN_POLICY_RC \)\); then rm -f "\$POLICY_RC"/);
});

test('a failed CVE gate stops nginx (fail closed)', () => {
  const fn = /check_floor\(\) \{([\s\S]*?)\n\}/.exec(script());
  assert.ok(fn, 'check_floor not found');
  assert.match(fn[1], /systemctl stop nginx[\s\S]*exit 1/,
    'a re-provision onto an older nginx must not leave it serving');
});
