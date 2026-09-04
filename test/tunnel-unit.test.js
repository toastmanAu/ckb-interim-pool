'use strict';
/**
 * tunnel-unit.test.js — deploy/systemd/pool-tunnel.service.
 *
 * The tunnel ran under nohup until now, so a reboot took the public API down
 * silently. The unit fixes that, but it carries one setting that is easy to
 * drop and expensive to lose: --config.
 *
 * Without --config, cloudflared loads ~/.cloudflared/config.yml, which on the
 * pool host belongs to an unrelated tunnel. On 2026-09-04 exactly that omission
 * (on `tunnel route dns`) created a DNS record against the wrong tunnel in the
 * wrong zone. A unit missing it would start cleanly and serve the wrong ingress.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const UNIT = path.join(__dirname, '..', 'deploy', 'systemd', 'pool-tunnel.service');
const unit = () => fs.readFileSync(UNIT, 'utf8');
const execStart = () => /^ExecStart=(.*)$/m.exec(unit())[1];

test('ExecStart passes --config', () => {
  assert.match(execStart(), /--config\s+\S/,
    'without it cloudflared silently loads another tunnel\'s config');
});

test('the config path is absolute', () => {
  const m = /--config\s+(\S+)/.exec(execStart());

  assert.ok(m, '--config present');
  assert.ok(path.isAbsolute(m[1]),
    `systemd does not expand ~ or $HOME in ExecStart — "${m[1]}" would be read ` +
    'as a relative path and the unit would fail or pick up the wrong file');
});

test('runs the tunnel by name, not just the config', () => {
  assert.match(execStart(), /tunnel run pool\b/);
});

test('restarts on failure', () => {
  assert.match(unit(), /^Restart=always$/m,
    'a tunnel that dies takes the public API down with it');
});

// ProtectHome=true would deny access to ~/.cloudflared, where both the
// credentials JSON and pool.yml live — the unit would fail to start.
test('does not deny access to the credentials directory', () => {
  const m = /^ProtectHome=(\S+)$/m.exec(unit());

  assert.ok(m, 'ProtectHome is set explicitly rather than left to default');
  assert.notStrictEqual(m[1], 'true',
    'the tunnel reads its credentials from a home directory');
});
