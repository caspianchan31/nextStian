import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const root = process.cwd();
const windows = process.platform === 'win32';
const bash = windows ? 'C:\\Program Files\\Git\\bin\\bash.exe' : '/bin/bash';
// Git Bash 每起一个进程要几百毫秒，一次部署要几十个，所以 Windows 上默认跳过。
const enabled = !windows || (process.env.NEXTSTIAN_TEST_DEPLOY === '1' && existsSync(bash));
const slash = (value: string) => value.replaceAll('\\', '/');

const fakes: Record<string, string> = {
  docker: `#!/usr/bin/env bash
state="$FAKE_STATE"
echo "$*" >>"$state/calls"
compose_file="$NEXTSTIAN_DEPLOY_ROOT/nextstian-test/docker-compose.yml"
[[ -f "$compose_file" ]] || compose_file="$NEXTSTIAN_DEPLOY_ROOT/nextstian-prod/docker-compose.yml"
running="$(cat "$state/running")"
case "$*" in
  "compose "*" ps -a -q nextstian") echo cid ;;
  "compose "*" up -d --no-deps nextstian")
    sed -nE 's#^[[:space:]]*image:[[:space:]]*(([^[:space:]]*/)?nextstian:[^[:space:]]*)$#\\1#p' "$compose_file" >"$state/running" ;;
  "pull "*) echo "\${@: -1}" >>"$state/images" ;;
  "compose "*" config -q") ;;
  "compose "*pg_dump*) [[ -f "$state/dump-fail" ]] && exit 1; echo DUMPDATA ;;
  "compose "*pg_restore*) cat >/dev/null ;;
  "inspect -f {{.Config.Image}} {{"*)
    health=healthy
    grep -qx "$running" "$state/bad" && health=unhealthy
    echo "$running running $health 0" ;;
  "inspect -f {{.Config.Image}} cid") echo "$running" ;;
  "inspect -f "*HostPort*) echo 13001 ;;
  "image inspect -f "*) echo "" ;;
  "image inspect "*) grep -qx "$3" "$state/images" ;;
  "buildx build "*)
    [[ -f "$state/build-fail" ]] && exit 1
    while (($#)); do [[ "$1" == -t ]] && echo "$2" >>"$state/images"; shift; done ;;
  "run --rm "*) echo '{"entries":[{"tag":"0000_init"}]}' ;;
  "info "*) echo / ;;
  "logs "*) echo "fake log" ;;
  *) echo "unexpected docker $*" >&2; exit 99 ;;
esac
`,
  curl: `#!/usr/bin/env bash
[[ "\${@: -1}" == */api/mcp ]] && printf 401 || printf 200
`,
  flock: `#!/usr/bin/env bash
[[ ! -f "$FAKE_STATE/locked" ]]
`,
  'fake-ssh': `#!/usr/bin/env bash
while [[ "$1" == -o ]]; do shift 2; done
shift
exec bash -c "$1"
`,
};

describe.skipIf(!enabled)('deploy scripts', { timeout: windows ? 240_000 : 45_000 }, () => {
  let base = '';
  let bin = '';
  let state = '';
  let site = '';

  const composeText = (image: string) =>
    `services:\n  postgres:\n    image: postgres:19-alpine\n  nextstian:\n    image: ${image}\n    container_name: nextstian-test\n`;

  async function setup(target: 'test' | 'prod' = 'test') {
    site = path.join(base, 'opt', `nextstian-${target}`);
    await mkdir(site, { recursive: true });
    await writeFile(path.join(site, 'docker-compose.yml'), composeText('nextstian:old'));
  }

  const run = (script: string, args: string[], env: Record<string, string> = {}) =>
    new Promise<{ code: number; output: string }>((resolve) => {
      execFile(
        bash,
        ['-c', 'cd "$1" && export PATH="$PWD:$PATH" && cd "$2" && shift 2 && exec bash "$@"', 'run', slash(bin), slash(root), script, ...args],
        {
          env: {
            ...process.env,
            FAKE_STATE: slash(state),
            NEXTSTIAN_DEPLOY_ROOT: slash(path.join(base, 'opt')),
            NEXTSTIAN_DEPLOY_POLL_SECONDS: '0',
            ...env,
          },
        },
        (error, stdout, stderr) => {
          resolve({ code: error ? Number(error.code ?? 1) : 0, output: stdout + stderr });
        },
      );
    });

  const healthTimeout = windows ? '20' : '5';
  const remote = (action: string, target: string, ...args: string[]) =>
    run('scripts/deploy-remote.sh', [action, target, '--health-timeout', healthTimeout, ...args]);
  const read = (file: string) => readFile(path.join(site, file), 'utf8');
  const running = async () => (await readFile(path.join(state, 'running'), 'utf8')).trim();
  const history = async () =>
    (await read('.deploy/history.tsv')).trim().split('\n').map((line) => line.split('\t').slice(1, 5));

  beforeEach(async () => {
    base = await mkdtemp(path.join(os.tmpdir(), 'nextstian-deploy-test-'));
    bin = path.join(base, 'bin');
    state = path.join(base, 'state');
    await mkdir(bin);
    await mkdir(state);
    for (const [name, body] of Object.entries(fakes)) {
      await writeFile(path.join(bin, name), body);
      await chmod(path.join(bin, name), 0o755);
    }
    await writeFile(path.join(state, 'running'), 'nextstian:old\n');
    await writeFile(path.join(state, 'images'), 'nextstian:old\nnextstian:new\n');
    await writeFile(path.join(state, 'bad'), '');
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it('backs up, switches only the app image, and records the deploy', async () => {
    await setup();
    const result = await remote('deploy', 'test', '--image', 'nextstian:new');
    expect(result.code, result.output).toBe(0);
    expect(await read('docker-compose.yml')).toBe(composeText('nextstian:new'));
    expect(await running()).toBe('nextstian:new');
    const backups = await readdir(path.join(site, 'backups'));
    expect(backups).toEqual([expect.stringMatching(/^nextstian-test-before-new-\d{8}T\d{6}Z\.dump$/)]);
    expect((await readdir(site)).filter((name) => name.startsWith('docker-compose.yml.before-new-'))).toHaveLength(1);
    expect(await history()).toEqual([['deploy', 'ok', 'nextstian:old', 'nextstian:new']]);
  });

  it('restores the previous image when the new one is unhealthy', async () => {
    await setup();
    await writeFile(path.join(state, 'bad'), 'nextstian:new\n');
    const result = await remote('deploy', 'test', '--image', 'nextstian:new', '--health-timeout', healthTimeout);
    expect(result.code, result.output).toBe(1);
    expect(await read('docker-compose.yml')).toBe(composeText('nextstian:old'));
    expect(await running()).toBe('nextstian:old');
    expect(await history()).toEqual([['deploy', 'reverted', 'nextstian:old', 'nextstian:new']]);
  });

  it('pulls a released registry image and rolls back between registry tags', async () => {
    const registry = 'ghcr.io/caspianchan31/nextstian';
    await setup();
    await writeFile(path.join(site, 'docker-compose.yml'), composeText(`${registry}:1.1.0`));
    await writeFile(path.join(state, 'running'), `${registry}:1.1.0\n`);
    await writeFile(path.join(state, 'images'), `${registry}:1.1.0\n`);

    const foreign = await remote('deploy', 'test', '--image', 'ghcr.io/caspianchan31/other:1.2.0');
    expect(foreign.code, foreign.output).toBe(1);
    expect(await read('docker-compose.yml')).toBe(composeText(`${registry}:1.1.0`));

    const result = await remote('deploy', 'test', '--image', `${registry}:1.2.0`);
    expect(result.code, result.output).toBe(0);
    expect(await read('docker-compose.yml')).toBe(composeText(`${registry}:1.2.0`));
    expect(await readFile(path.join(state, 'calls'), 'utf8')).toContain(`pull -q ${registry}:1.2.0`);
    expect(await readdir(path.join(site, 'backups'))).toEqual([expect.stringMatching(/^nextstian-test-before-1\.2\.0-/)]);

    const reverted = await remote('rollback', 'test');
    expect(reverted.code, reverted.output).toBe(0);
    expect(await running()).toBe(`${registry}:1.1.0`);
  });

  it('rolls back to the image recorded before the current deploy', async () => {
    await setup();
    expect((await remote('deploy', 'test', '--image', 'nextstian:new')).code).toBe(0);
    const result = await remote('rollback', 'test');
    expect(result.code, result.output).toBe(0);
    expect(await running()).toBe('nextstian:old');
    expect((await history()).at(-1)).toEqual(['rollback', 'ok', 'nextstian:new', 'nextstian:old']);
  });

  it('leaves the site untouched when the database backup fails', async () => {
    await setup();
    await writeFile(path.join(state, 'dump-fail'), '');
    const result = await remote('deploy', 'test', '--image', 'nextstian:new');
    expect(result.code, result.output).toBe(1);
    expect(await read('docker-compose.yml')).toBe(composeText('nextstian:old'));
    expect(await readFile(path.join(state, 'calls'), 'utf8')).not.toContain(' up -d');
  });

  it('refuses production without confirmation, a held lock, and a drifted compose file', async () => {
    await setup('prod');
    const unconfirmed = await remote('deploy', 'prod', '--image', 'nextstian:new');
    expect(unconfirmed.code).toBe(1);
    expect(unconfirmed.output).toContain('--confirm-prod');

    await writeFile(path.join(state, 'locked'), '');
    const locked = await remote('deploy', 'prod', '--image', 'nextstian:new', '--confirm-prod');
    expect(locked.code).toBe(1);
    expect(locked.output).toContain('另一个部署');
    await rm(path.join(state, 'locked'));

    await writeFile(path.join(state, 'running'), 'nextstian:manual\n');
    const drifted = await remote('deploy', 'prod', '--image', 'nextstian:new', '--confirm-prod');
    expect(drifted.code).toBe(1);
    expect(drifted.output).toContain('不一致');
    expect(await read('docker-compose.yml')).toBe(composeText('nextstian:old'));
  });

  it('ships a commit over ssh, builds it, and keeps the site when the build fails', async () => {
    await setup();
    const env = { NEXTSTIAN_DEPLOY_HOST: 'deploy@example.invalid', NEXTSTIAN_SSH: 'fake-ssh' };

    await writeFile(path.join(state, 'build-fail'), '');
    const deployHead = ['deploy', 'test', 'HEAD', '--min-free-gb', '0', '--health-timeout', healthTimeout];
    const failed = await run('scripts/deploy.sh', deployHead, env);
    expect(failed.code, failed.output).toBe(1);
    expect(failed.output).toContain('镜像构建失败');
    expect(await running()).toBe('nextstian:old');

    await rm(path.join(state, 'build-fail'));
    const built = await run('scripts/deploy.sh', deployHead, env);
    expect(built.code, built.output).toBe(0);
    expect(await running()).toMatch(/^nextstian:\d+\.\d+\.\d+-[0-9a-f]{7}$/);
    const calls = await readFile(path.join(state, 'calls'), 'utf8');
    const source = calls.match(/buildx build .* (\/tmp\/nextstian-deploy\.\w+)/)?.[1];
    expect(source).toBeDefined();
    expect((await run('-c', [`test ! -e ${source}`])).code).toBe(0);
  });
});
