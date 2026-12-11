// One command for a lab day: every app the participant and the researcher use runs on this computer against a local "lab" copy of one research.
//
//   npm run lab                      start (research 97): fresh copy from Neon, then all apps and the EEG recorder
//   npm run lab -- --lan 172.20.10.2 the participant works on another device in the same network
//   npm run lab:stop                 stop everything
// Options: --research <id>  --db <name ending in _lab>  --remote <url>  --no-recorder  --rebuild-db (after a schema change)
//
// Results travel back to Neon only when you press "Prenesi u Neon" on the lab sessions page. Logs: <admin repo>/lab-logs/.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ADMIN = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DOCS = resolve(ADMIN, '..');
const REVIEW = join(DOCS, 'code-review-ai');
const TLX = join(DOCS, 'Nasa-TLX-FullImplementation-AndrejKatin');
const FORMS = join(DOCS, 'forms-andrejkatin');
const RECORDER = 'C:\\Users\\Andrej\\source\\repos\\EmotivEEG_DataCollecting\\EmotivEEG_DataCollecting\\bin\\Debug\\net8.0\\EmotivEEG_DataCollecting.exe';
const PG = 'beyondai-protocol-pg';
// Every other app of the platform, against the same lab database: [name, folder, web port, API port, setting that holds its address].
const OTHERS = [
  ['Upitnik 1 (REI-40)', 'rei40-andrejkatin', 4300, 4310, 'REI40_APP_URL'],
  ['Upitnik 2 (Big Five)', 'bigfive-andrejkatin', 4301, 4311, 'BIGFIVE_APP_URL'],
  ['Consent', 'consent-andrejkatin', 4303, 4313, 'CONSENT_APP_URL'],
  ['Task', 'task-app-andrejkatin', 4304, 4314, 'TASK_APP_URL'],
  ['Demographics', 'demographics-andrejkatin', 4305, 4315, 'DEMOGRAPHIC_APP_URL'],
  ['Sheets', 'sheets-andrejkatin', 4307, 4317, 'SHEETS_APP_URL'],
  ['Programming task', 'code-andrejkatin', 4308, 4318, 'CODE_APP_URL'],
  ['Booking', 'booking-andrejkatin', 4309, 4319, 'BOOKING_APP_URL'],
];
const PORTS = [4312, 4302, 4316, 4306, 4000, 4201, 5000, 4202, ...OTHERS.flatMap((o) => [o[2], o[3]])];

const argv = process.argv.slice(2);
const command = argv[0] ?? 'start';
const option = (name, fallback) => { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : fallback; };
const flag = (name) => argv.includes('--' + name);
const fail = (message) => { console.error('\n' + message); process.exit(1); };

function envFile(path) {
  if (!existsSync(path)) return {};
  return Object.fromEntries(readFileSync(path, 'utf8').split(/\r?\n/).map((l) => l.match(/^([A-Z0-9_]+)=(.*)$/)).filter(Boolean)
    .map((m) => [m[1], m[2].trim().replace(/^"(.*)"$/, '$1')]));
}

function stop() {
  const netstat = spawnSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8' }).stdout
    + spawnSync('netstat', ['-ano', '-p', 'TCPv6'], { encoding: 'utf8' }).stdout;
  const pids = new Set();
  for (const line of netstat.split(/\r?\n/)) {
    const m = line.trim().match(/^TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)$/);
    if (m && PORTS.includes(Number(m[1])) && Number(m[2]) > 4) pids.add(m[2]);
  }
  for (const pid of pids) spawnSync('taskkill', ['/F', '/T', '/PID', pid]);
  spawnSync('taskkill', ['/F', '/IM', 'EmotivEEG_DataCollecting.exe']);
  console.log(`Stopped (${pids.size} server process(es)).`);
}

if (command === 'stop') { stop(); process.exit(0); }
if (command !== 'start') fail('Use: node scripts/lab.mjs start|stop');

// ── Settings ────────────────────────────────────────────────────────────────
const researchId = Number(option('research', 97));
const database = option('db', 'beyondai_lab');
if (!database.endsWith('_lab')) fail('The lab database name must end in _lab (a pull replaces everything in it).');
const adminLocal = envFile(join(ADMIN, '.env.local'));
const remote = option('remote', envFile(join(ADMIN, '.env')).DATABASE_URL);
if (!remote) fail('No online database address (DATABASE_URL in the admin .env).');
const localUrl = `postgresql://postgres:postgres@127.0.0.1:5434/${database}`;
const host = option('lan', 'localhost');
const engineSecret = adminLocal.PROTOCOL_ENGINE_SECRET;
if (!engineSecret) fail('PROTOCOL_ENGINE_SECRET is missing in the admin .env.local');

stop();

// ── Local database ──────────────────────────────────────────────────────────
const docker = (args, opts = {}) => spawnSync('docker', args, { encoding: 'utf8', ...opts });
if (docker(['start', PG]).status !== 0) fail('Docker is not running (start Docker Desktop and try again).');
for (let i = 0; i < 30 && docker(['exec', PG, 'pg_isready', '-U', 'postgres']).status !== 0; i++) spawnSync('node', ['-e', 'setTimeout(()=>{},1000)']);

const psql = (db, sql) => docker(['exec', PG, 'psql', '-U', 'postgres', '-d', db, '-At', '-c', sql]).stdout?.trim();
let exists = psql('postgres', `SELECT 1 FROM pg_database WHERE datname = '${database}'`) === '1';
if (exists && flag('rebuild-db')) {
  const synced = psql(database, `SELECT to_regclass('"_LabSync"') IS NOT NULL`) === 't';
  if (synced) {
    const check = spawnSync('node', ['--input-type=module', '-e',
      "import('./server/lab-sync/sync.mjs').then(async m => { const s = await m.labStatus(m.labSyncConfig()); process.exit(s.pending.total ? 2 : 0); })"],
      { cwd: ADMIN, env: { ...process.env, DB_MODE: 'local', LOCAL_DATABASE_URL: localUrl, LAB_SYNC_REMOTE_URL: remote } });
    if (check.status !== 0) fail('Not rebuilt: the lab database has results that are not in Neon yet. Push them first.');
  }
  psql('postgres', `DROP DATABASE "${database}" WITH (FORCE)`);
  exists = false;
}
if (!exists) {
  console.log('Creating the lab database (structure copied from the online one)...');
  psql('postgres', `CREATE DATABASE "${database}"`);
  // pg_dump runs inside the container; a test "online" database in the same container is reached on its internal port.
  const fromContainer = remote.replace('-pooler', '').replace(/(localhost|127\.0\.0\.1):5434/, 'localhost:5432');
  const copy = docker(['exec', '-e', `U=${fromContainer}`, PG, 'sh', '-c',
    'set -o pipefail 2>/dev/null; pg_dump "$U" --schema-only --no-owner --no-privileges | grep -v "SET (pg_attver=" | psql -U postgres -d "$0" -q -o /dev/null -v ON_ERROR_STOP=1', database]);
  if (copy.status !== 0 || psql(database, `SELECT to_regclass('"Research"') IS NOT NULL`) !== 't') {
    psql('postgres', `DROP DATABASE "${database}" WITH (FORCE)`);
    fail('Could not copy the database structure (is the internet connection up?).\n' + (copy.stderr ?? '').split('\n').slice(0, 5).join('\n'));
  }
}

console.log('Pulling research ' + researchId + ' from the online database...');
const pull = spawnSync('node', ['scripts/lab-pull.mjs', String(researchId)], {
  cwd: ADMIN, stdio: 'inherit', env: { ...process.env, DB_MODE: 'local', LOCAL_DATABASE_URL: localUrl, LAB_SYNC_REMOTE_URL: remote },
});
if (pull.status === 1) {
  const hasData = psql(database, `SELECT to_regclass('"_LabSync"') IS NOT NULL`) === 't';
  if (!hasData) fail('The first pull failed, so there is nothing to work with.');
  console.log('Continuing with the copy pulled earlier.');
}

// ── Apps ────────────────────────────────────────────────────────────────────
const logs = join(ADMIN, 'lab-logs');
mkdirSync(logs, { recursive: true });
function run(name, cwd, exe, args, env = {}) {
  const out = openSync(join(logs, name + '.log'), 'w');
  const child = spawn(exe, args, { cwd, env: { ...process.env, ...env }, detached: true, stdio: ['ignore', out, out], windowsHide: true });
  child.unref();
}
const ng = (name, cwd, extra = []) => run(name, cwd, process.execPath,
  [join(cwd, 'node_modules', '@angular', 'cli', 'bin', 'ng.js'), 'serve', ...extra, ...(host === 'localhost' ? [] : ['--host', '0.0.0.0'])]);

const dbEnv = { DB_MODE: 'local', LOCAL_DATABASE_URL: localUrl };
const url = (port) => `http://${host}:${port}`;
const appUrls = { FORMS_APP_URL: url(4306), CODE_REVIEW_APP_URL: url(4202), NASA_TLX_APP_URL: url(4201), ...Object.fromEntries(OTHERS.map((o) => [o[4], url(o[2])])) };

run('admin-api', ADMIN, process.execPath, ['server/index.mjs'], {
  ...adminLocal, ...dbEnv, PORT: '4312', LAB_SYNC_REMOTE_URL: remote,
  ...appUrls, LAB_CODE_REVIEW_URL: url(4202),
});
ng('admin-web', ADMIN);
run('forms-api', FORMS, process.execPath, ['server.mjs'], { ...envFile(join(FORMS, '.env.local')), ...dbEnv, PORT: '4316', PROTOCOL_ENGINE_SECRET: engineSecret });
ng('forms-web', FORMS);

for (const [, folder, webPort, apiPort] of OTHERS) {
  const dir = join(DOCS, folder);
  if (!existsSync(join(dir, 'server.mjs'))) continue;
  const short = folder.replace('-andrejkatin', '');
  // No mail settings: nothing may be e-mailed from the lab.
  run(short + '-api', dir, process.execPath, ['server.mjs'], {
    ...envFile(join(dir, '.env.local')), ...dbEnv, ...appUrls, PORT: String(apiPort),
    PROTOCOL_ENGINE_URL: 'http://localhost:4312', PROTOCOL_ENGINE_SECRET: engineSecret,
    GMAIL_USER: '', GMAIL_APP_PASSWORD: '', MAIL_RELAY_URL: '', MAIL_RELAY_SECRET: '',
  });
  ng(short + '-web', dir, ['--port', String(webPort)]);
}

// NASA-TLX serves its built server: build again when any source is newer than the build.
const newest = (path) => !existsSync(path) ? 0 : statSync(path).isDirectory()
  ? Math.max(0, ...readdirSync(path).map((f) => newest(join(path, f)))) : statSync(path).mtimeMs;
const tlxServer = join(TLX, 'dist', 'nasa-tlx-full-implementation-andrej-katin', 'server', 'server.mjs');
if (!existsSync(tlxServer) || Math.max(newest(join(TLX, 'src')), newest(join(TLX, 'api')), newest(join(TLX, 'server.ts'))) > statSync(tlxServer).mtimeMs) {
  console.log('Building NASA-TLX (its sources changed)...');
  if (spawnSync(process.execPath, [join(TLX, 'node_modules', '@angular', 'cli', 'bin', 'ng.js'), 'build'], { cwd: TLX, stdio: 'ignore' }).status !== 0) fail('The NASA-TLX build failed.');
}
run('tlx-api', TLX, process.execPath, [tlxServer], {
  ...envFile(join(TLX, '.env.local')), ...dbEnv, PORT: '4000', EEG_CONTROL_ENABLED: 'true', EEG_CONTROL_URL: 'http://localhost:5900', PROTOCOL_ENGINE_SECRET: engineSecret,
});
ng('tlx-web', TLX, ['--port', '4201']);

run('review-api', join(REVIEW, 'backend', 'CodeReviewAI.Api'), 'dotnet', ['run', '--launch-profile', 'http'], {
  Study__DatabaseUrl: localUrl, AdminDashboard__BaseUrl: 'http://localhost:4312', AdminDashboard__EngineSecret: engineSecret,
  // Phase lengths come from the backend defaults (60 s, the pause 30 s): no override here.
  Eeg__Enabled: flag('no-recorder') ? 'false' : 'true',
});
ng('review-web', join(REVIEW, 'frontend'));

if (!flag('no-recorder')) {
  if (!existsSync(RECORDER)) console.log('EEG recorder not found, start it by hand: ' + RECORDER);
  else {
    // Its own console window, so its messages stay visible.
    spawn('cmd.exe', ['/c', 'start', '"EEG recorder"', RECORDER], {
      cwd: dirname(RECORDER), windowsVerbatimArguments: true, stdio: 'ignore',
      env: { ...process.env, EEG_LIVE_SECRET: adminLocal.EEG_LIVE_SECRET ?? '', EEG_UPLOAD_URL: 'http://localhost:4312/api/eeg-recorder/upload', EEG_UPLOAD_SECRET: adminLocal.EEG_UPLOAD_SECRET ?? '' },
    });
  }
}

// ── Wait until everything answers ───────────────────────────────────────────
const targets = {
  'Admin (laboratorija)': ['http://localhost:4302', '/lab-sessions'], 'Admin API': ['http://localhost:4312/api/admin/lab-sync', ''],
  'Code Review': ['http://localhost:4202', ''], 'Code Review API': ['http://localhost:5000/health', ''],
  'NASA-TLX': ['http://localhost:4201', ''], 'NASA-TLX API': ['http://localhost:4000', ''],
  'Forms': ['http://localhost:4306', ''], 'Forms API': ['http://localhost:4316/api/link/x', ''],
  ...Object.fromEntries(OTHERS.flatMap(([name, , webPort, apiPort]) => [[name, [`http://localhost:${webPort}`, '']], [name + ' API', [`http://localhost:${apiPort}/api/link/x`, '']]])),
};
const up = new Set();
console.log('Waiting for the apps (about a minute)...');
for (let i = 0; i < 150 && up.size < Object.keys(targets).length; i++) {
  await new Promise((r) => setTimeout(r, 2000));
  for (const [name, [address]] of Object.entries(targets)) {
    if (up.has(name)) continue;
    try { await fetch(address, { signal: AbortSignal.timeout(1500) }); up.add(name); } catch { /* not yet */ }
  }
}
for (const [name, [address, path]] of Object.entries(targets)) {
  if (!name.includes('API')) console.log(`  ${up.has(name) ? 'ok  ' : 'NOT '} ${name.padEnd(22)} ${address.replace('localhost', host)}${path}`);
  else if (!up.has(name)) console.log(`  NOT  ${name} (see lab-logs)`);
}
console.log(up.size === Object.keys(targets).length ? '\nLab is ready.' : '\nSomething did not start; the logs are in ' + logs);
process.exit(up.size === Object.keys(targets).length ? 0 : 1);
