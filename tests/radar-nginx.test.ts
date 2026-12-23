/** BR #4: render both templates without contacting a server or invoking Certbot. */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/ci/setup-nginx-https.sh', import.meta.url));
const deployed = readFileSync(new URL('../deploy/nginx/api.xmianai.com.conf', import.meta.url), 'utf8');
const render = (flag: '--print-config' | '--print-bootstrap') =>
  execFileSync('bash', [script, flag], { encoding: 'utf8', env: { PATH: '/bin:/usr/bin' } });

// BR #4: run the real control flow in a temporary directory. Only text
// utilities are available. The DNS, certificate and service commands are stubs.
function simulateSite(site: string, ...args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'br-nginx-'));
  const file = join(dir, 'api.xmianai.com.conf');
  try {
    writeFileSync(file, site);
    const setup = readFileSync(script, 'utf8').replaceAll('/etc/nginx/conf.d/', '$TEST_DIR/');
    assert.match(setup, /SITE_CONF="\$TEST_DIR\//);
    const input = `
      cat() { /bin/cat "$@"; }
      cmp() { /usr/bin/cmp "$@"; }
      grep() { /usr/bin/grep "$@"; }
      sed() { /usr/bin/sed "$@"; }
      awk() { /usr/bin/awk "$@"; }
      head() { /usr/bin/head "$@"; }
      curl() { echo 192.0.2.1; }
      getent() { echo 192.0.2.1; }
      nginx() { echo checked; }
      systemctl() { echo systemctl "$@"; }
      certbot() { echo issued; }
    ` + setup;
    const result = spawnSync('/bin/bash', ['-s', '--', ...args], {
      input, cwd: dir, encoding: 'utf8', env: { PATH: dir, TEST_DIR: dir },
    });
    return { ...result, site: readFileSync(file, 'utf8') };
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

test('BR #4: certificate setup only upgrades the unchanged bootstrap and never reports legacy HTTP as TLS', () => {
  const bootstrap = render('--print-bootstrap');
  const tls = simulateSite(bootstrap, '--cert-only');
  assert.equal(tls.status, 0, tls.stderr);
  assert.equal(tls.site, deployed.replaceAll('/live/xmianai.com/', '/live/api.xmianai.com/'));
  assert.match(tls.stdout, /issued\nchecked\nsystemctl reload nginx/);
  for (const previous of ['server { listen 80; server_name api.xmianai.com; }', bootstrap + '# local changes\n']) {
    const result = simulateSite(previous, '--cert-only');
    assert.equal(result.status, 3);
    assert.match(result.stderr, /--print-config/);
    assert.doesNotMatch(result.stdout, /HTTPS 就绪|issued/);
    assert.equal(result.site, previous);
  }
});

test('BR #4: private HTTPS locations survive renewal and are never added to new sites', () => {
  assert.doesNotMatch(deployed, /\/admin\/moni/);
  const custom = 'server {\n    listen 443 ssl;\n    location ^~ /admin/moni/ { return 403; }\n}\n';
  for (const args of [[], ['--ssl-from-uat'], ['--cert-only']]) {
    const result = simulateSite(custom, ...args);
    const renew = args.includes('--cert-only');
    assert.equal(result.status, renew ? 0 : 3, result.stderr);
    assert.equal(result.site, custom);
    assert.equal(result.stdout.includes('issued'), renew);
    assert.doesNotMatch(result.stdout, /HTTPS 就绪/);
  }
});

test('BR #4: TLS preview matches the installed template and preserves speech proxies', () => {
  execFileSync('bash', ['-n', script]);
  assert.equal(render('--print-config'), deployed);
  assert.match(deployed, /location = \/ai\/stt\/realtime \{[^}]+Connection "upgrade";[^}]+proxy_buffering off;/);
  assert.match(deployed, /location = \/ai\/tts\/stream \{[^}]+proxy_buffering off;[^}]+gzip off;/);
  const tls = deployed.split('listen 443 ssl;')[1]!.split('listen 80;')[0]!;
  const proxies = [...tls.matchAll(/location (?:~\* [^\s]+|\/) \{([^}]+)\}/g)];
  assert.equal(proxies.length, 2);
  assert.match(proxies[0]![1]!, /access_log .* xm_radar;/);
  assert.equal(proxies[0]![1]!.replace(/\s*access_log [^;]+;/, ''), proxies[1]![1]);
});

test('BR #4: URI map produces only fixed labels for legacy, product and authenticated routes', () => {
  const map = deployed.match(/map \$uri \$xm_radar_route \{([^}]+)\}/)![1]!;
  const labels = map.trim().split('\n').map((line) => {
    const entry = line.trim().match(/^(\S+)\s+([a-z.-]+);$/);
    assert.ok(entry, 'all output labels must be constants');
    return { key: entry[1]!, label: entry[2]! };
  });
  const route = (input: string) => {
    const path = new URL(input, 'https://test.invalid').pathname;
    return labels.find(({ key }) => key === path)?.label
      ?? labels.find(({ key }) => key.startsWith('~') && new RegExp(key.slice(1)).test(path))?.label
      ?? labels.find(({ key }) => key === 'default')?.label;
  };
  for (const [prefix, kind] of [['', 'legacy'], ['vendor/thin-mattress/', 'thin-mattress'], ['vendor/radar/', 'radar']]) {
    for (const op of ['datapost', 'reportpost']) {
      for (const suffix of ['/private', '?token=private']) {
        assert.equal(route('/api/radar/' + prefix + op + suffix), kind + '.' + op);
      }
    }
  }
  assert.equal(route('/api/radar/bind/status?mac=private'), 'app.bind.status');
  assert.equal(route('/admin/radar/bind/issue'), 'admin.bind.issue');
  assert.equal(route('/admin/radar/bind/revoke'), 'admin.bind.revoke');
  assert.equal(route('/api/radar/unknown/private'), 'app.other');
  assert.equal(route('/admin/radar/unknown/private'), 'admin.other');
});

test('BR #4: only radar locations override access logs and only legacy HTTP callbacks reach the API', () => {
  for (const site of [deployed, render('--print-bootstrap')]) {
    const format = site.match(/log_format xm_radar ([^;]+);/)![1]!;
    assert.deepEqual(format.match(/\$\w+/g), ['$time_iso8601', '$scheme', '$xm_radar_route', '$status', '$request_time']);
    assert.doesNotMatch(site, /^\s*error_log\s/m);
    const locations = [...site.matchAll(/location ([^{]+)\{([^}]+)\}/g)];
    const logged = locations.filter(m => m[2]!.includes('access_log'));
    assert.equal(logged.length, site.includes('listen 443 ssl;') ? 3 : 2);
    assert.equal(logged.length, site.match(/\baccess_log\s/g)?.length);
    for (const [, path, body] of logged) {
      assert.match(path!, /radar/);
      assert.match(body!, /access_log \/var\/log\/nginx\/sleep-radar-access\.log xm_radar;/);
    }
    const http = site.split('listen 80;')[1]!;
    assert.match(http, /location ~ \^\/api\/radar\/\(datapost\|reportpost\)[^{]*\{[^}]+proxy_pass http:\/\/sleep_api;/);
    assert.match(http, /location ~\* [^{]+\{[^}]+return 301 https:\/\/\$host\$request_uri;/);
    assert(http.indexOf('location ~ ^/api/radar/') < http.indexOf('location ~* '));
    assert.doesNotMatch(http, /^    return 301/m);
  }
});
