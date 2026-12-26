import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { request as requestDockerSocket } from 'node:http';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { MilvusClient } from '@zilliz/milvus2-sdk-node';
import { z } from 'zod';
import { milvusStatusOk } from '../../src/server/faq/policy-vectors/milvus-store.js';

const services = ['milvus', 'etcd', 'minio'] as const;
type Service = (typeof services)[number];
const composeFile = fileURLToPath(new URL('./compose.vector-bench.yaml', import.meta.url));
const imageTags: Record<Service, string> = {
  milvus: 'milvusdb/milvus:v2.6.28',
  etcd: 'quay.io/coreos/etcd:v3.5.25',
  minio: 'milvusdb/minio:RELEASE.2024-12-18T13-15-44Z'
};
const dataPaths: Record<Service, string> = { milvus: '/var/lib/milvus', etcd: '/etcd', minio: '/data' };
const probePaths: Record<Service, string> = { milvus: '/var/lib/milvus', etcd: '/probe/etcd', minio: '/probe/minio' };
const expectedResources: Record<Service, { cpu: number; memory: number }> = {
  milvus: { cpu: 6, memory: 8 * (1024 ** 3) },
  etcd: { cpu: 1, memory: 512 * (1024 ** 2) },
  minio: { cpu: 1, memory: 512 * (1024 ** 2) }
};
const BOOTSTRAP_PASSWORD = 'Milvus';
const ADMIN_TIMEOUT_MS = 20_000;
const ownerName = 'instance-ownership.json';
const accessName = 'instance-access.json';
const localContext = process.platform === 'win32' ? 'desktop-linux' : 'default';
const projectLabel = 'com.docker.compose.project';
const tokenLabel = 'io.shopcare.bench.token';
const runLabel = 'io.shopcare.bench.run';
const labelsSchema = z.record(z.string(), z.string());
const serviceStrings = z.object({ milvus: z.string(), etcd: z.string(), minio: z.string() });
const containerSchema = z.object({
  Id: z.string(),
  Name: z.string(),
  Image: z.string(),
  Config: z.object({ Labels: labelsSchema }),
  State: z.object({ Running: z.boolean() }),
  HostConfig: z.object({ Memory: z.number(), NanoCpus: z.number(), NetworkMode: z.string(), ReadonlyRootfs: z.boolean() }),
  Mounts: z.array(z.object({ Type: z.string(), Name: z.string().optional(), Destination: z.string(), RW: z.boolean() })),
  NetworkSettings: z.object({
    Ports: z.record(z.string(), z.array(z.object({ HostIp: z.string(), HostPort: z.string() })).nullable()).nullable(),
    Networks: z.record(z.string(), z.object({ NetworkID: z.string() }))
  })
});
const storageSchema = z.object({ Name: z.string(), Driver: z.literal('local'), Labels: labelsSchema });
const networkSchema = z.object({
  Id: z.string(),
  Name: z.string(),
  Internal: z.literal(false),
  Driver: z.literal('bridge'),
  Labels: labelsSchema,
  Options: z.object({ 'com.docker.network.bridge.enable_ip_masquerade': z.literal('false') }),
  Containers: z.record(z.string(), z.unknown()).nullable()
});
const ownerSchema = z.object({
  version: z.literal(1),
  runId: z.string(),
  project: z.string(),
  token: z.string().regex(/^[0-9a-f]{32}$/u),
  daemonId: z.string(),
  context: z.string(),
  pid: z.number().int().positive(),
  requestedPort: z.number().int().nonnegative(),
  database: z.string(),
  address: z.string().optional(),
  namespaceAttempted: z.boolean(),
  initialized: z.boolean(),
  containers: serviceStrings.partial(),
  networkId: z.string().optional(),
  collections: z.array(z.string()),
  probeImageId: z.string().optional(),
  cleanupVerifiedAt: z.string().optional()
});
const accessSchema = z.object({ adminPassword: z.string().regex(/^[0-9a-f]{48}$/u), readerPassword: z.string().regex(/^[0-9a-f]{48}$/u) });
type Owner = z.infer<typeof ownerSchema>;
type Access = z.infer<typeof accessSchema>;

interface InstanceRequest {
  readonly runId: string;
  readonly runDirectory: string;
  readonly project?: string;
  readonly endpoint?: string;
}

type DockerCommand = (args: readonly string[], env?: NodeJS.ProcessEnv, timeoutMs?: number) => Promise<string>;
interface InstanceDependencies { readonly docker?: DockerCommand }

interface BenchDatabaseSample {
  readonly sampledAt: string;
  readonly method: string;
  readonly components: Readonly<Record<Service, number>>;
  readonly totalBytes: number;
}

export interface BenchInstance {
  readonly identity: {
    readonly address: string;
    readonly database: string;
    readonly project: string;
    readonly runId: string;
    readonly daemonId: string;
    readonly dockerContext: string;
    readonly resources: readonly { service: Service; containerId: string; volume: string; imageId: string;
      image: string; digests: string[]; cpuLimit: number; memoryBytes: number }[];
    readonly networkId: string;
    readonly minimumIndexedSegmentRows: number;
  };
  withAdmin<T>(call: (client: MilvusClient) => Promise<T>): Promise<T>;
  registerCollection(group: string): Promise<string>;
  collectionDescription(group: string): string;
  readonlyTarget(group: string): { address: string; database: string; username: string; password: string; physicalName: string };
  loadCollection(group: string): Promise<void>;
  releaseCollection(group: string): Promise<void>;
  deleteCollection(group: string): Promise<void>;
  sampleMemory(): Promise<BenchDatabaseSample>;
  sampleDisk(): Promise<BenchDatabaseSample>;
}

export function validateBenchInstanceRequest({ runId, project, endpoint }: InstanceRequest) {
  if (!/^[0-9a-f]{16}$/u.test(runId)) throw new Error('bench_invalid_run_id');
  const expected = `shopcare-bench-${runId}`;
  if (project !== undefined && project !== expected) throw new Error('bench_invalid_project');
  const match = endpoint === undefined ? undefined : /^127\.0\.0\.1:([1-9][0-9]{0,4})$/u.exec(endpoint);
  if (endpoint !== undefined && (!match || Number(match[1]) > 65_535)) throw new Error('bench_invalid_endpoint');
  return { project: expected, database: `bench_${runId}`, port: match ? Number(match[1]) : 0 };
}

function dockerEnvironment(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const blocked = /^(?:docker_(?:host|context|config|tls.*|cert_path)|compose_(?:file|env_files|project_name|profiles)|policy_vector_backend|milvus_.+)$/iu;
  if (Object.entries(process.env).some(([key, value]) => value && blocked.test(key))) throw new Error('bench_environment_override');
  const allowed = new Set(['path', 'systemroot', 'windir', 'temp', 'tmp', 'tmpdir', 'comspec', 'userprofile', 'home', 'appdata',
    'localappdata', 'programfiles', 'programfiles(x86)', 'programdata']);
  return { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.has(key.toLowerCase()))), ...extra };
}

/** 只传回受控的阶段与失败类别。Docker 原始输出可能携带本机路径或配置。 */
export function dockerFailureCode(args: readonly string[], stderr: string, timedOut = false): string {
  const words = args[0] === '--context' ? args.slice(2) : args;
  const stage = words[0] === 'compose' ? 'compose' :
    (['context', 'info', 'image', 'network', 'container', 'volume', 'exec'].find((item) => item === words[0]) ?? 'command');
  const categories = [
    ['endpoint_in_use', /address already in use|port is already allocated|failed to bind/iu],
    ['daemon_denied', /access is denied|permission denied|requires administrator/iu],
    ['daemon_missing', /error during connect|cannot connect to|connection refused/iu],
    ['image_missing', /no such image|pull access denied|unable to find image/iu],
    ['unhealthy', /is unhealthy|failed to start|wait timeout/iu],
    ['plugin_missing', /unknown command:\s+docker compose|compose.*not.*docker command|docker-compose.*not found|failed to fetch metadata/iu],
    ['invalid_config', /validating |invalid port|invalid hostport|invalid spec|invalid compose|invalid mount|unknown flag|unknown command|network.*internal/iu],
    ['name_conflict', /already in use|already exists|was not created for project/iu],
    ['missing_resource', /no such (?:container|network|volume)/iu]
  ] as const;
  const category = timedOut ? 'timeout' : categories.find(([, pattern]) => pattern.test(stderr))?.[0] ?? 'failed';
  return `bench_docker_${stage}_${category}`;
}

const runDocker: DockerCommand = (args, extra, timeout = 30_000) => new Promise((resolve, reject) => {
  execFile('docker', [...args], { env: dockerEnvironment(extra), timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, output, stderr) => {
    if (error) reject(new Error(dockerFailureCode(args, stderr, error.killed)));
    else resolve(output.trim());
  });
});

function json(text: string): unknown {
  return JSON.parse(text) as unknown;
}

async function dockerIdentity(command: DockerCommand) {
  const endpoint = z.string().parse(json(await command(['context', 'inspect', localContext, '--format', '{{json .Endpoints.docker.Host}}'])));
  const allowed = localContext === 'desktop-linux' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock';
  if (endpoint.toLowerCase() !== allowed.toLowerCase()) throw new Error('bench_docker_not_local');
  const docker: DockerCommand = (args, env, timeout) => command(['--context', localContext, ...args], env, timeout);
  const daemon = z.object({ ID: z.string().min(1), OSType: z.literal('linux'), NCPU: z.number(), MemTotal: z.number() }).parse(
    json(await docker(['info', '--format', '{{json .}}']))
  );
  return { docker, daemon };
}

function resourceNames(project: string) {
  return services.map((service) => `${project}-${service}`);
}

function probeName(project: string): string {
  return `${project}-disk-sample`;
}

const dockerTypes = ['container', 'volume', 'network'] as const;
type DockerType = (typeof dockerTypes)[number];

function namedList(docker: DockerCommand, type: DockerType, project: string, by: 'name' | 'label'): Promise<string[]> {
  const format = type === 'container' ? '{{.Names}}' : '{{.Name}}';
  const flags = type === 'container' ? ['--all'] : [];
  flags.push('--filter', by === 'name' ? `name=${project}` : `label=${projectLabel}=${project}`);
  return docker([type, 'ls', ...flags, '--format', format]).then((output) => output.split(/\r?\n/u).filter(Boolean));
}

async function resourcesFor(docker: DockerCommand, project: string) {
  const expected = { container: [...resourceNames(project), probeName(project)], volume: resourceNames(project), network: [`${project}-network`] };
  const lists = await Promise.all(dockerTypes.map(async (type) => {
    const [all, labelled] = await Promise.all([namedList(docker, type, project, 'name'), namedList(docker, type, project, 'label')]);
    if (labelled.some((name) => !expected[type].includes(name))) throw new Error('bench_unregistered_docker_resource');
    return all.filter((name) => expected[type].includes(name));
  }));
  return { container: lists[0]!, volume: lists[1]!, network: lists[2]! };
}

function labelsMatch(labels: Record<string, string>, owner: Owner): boolean {
  return labels[projectLabel] === owner.project && labels[tokenLabel] === owner.token && labels[runLabel] === owner.runId;
}

async function ownedResources(docker: DockerCommand, owner: Owner) {
  const names = await resourcesFor(docker, owner.project);
  async function inspect<T>(type: DockerType, namesToInspect: readonly string[], schema: z.ZodType<T>): Promise<T[]> {
    if (namesToInspect.length === 0) return [];
    return z.array(schema).parse(json(await docker([type, 'inspect', ...namesToInspect])));
  }
  const [containers, volumes, networks] = await Promise.all([
    inspect('container', names.container, containerSchema), inspect('volume', names.volume, storageSchema),
    inspect('network', names.network, networkSchema)
  ]);
  const network = networks[0];
  for (const container of containers) {
    if (container.Name === `/${probeName(owner.project)}`) {
      const valid = owner.probeImageId !== undefined && container.Image === owner.probeImageId && labelsMatch(container.Config.Labels, owner) &&
        container.Config.Labels['io.shopcare.bench.role'] === 'disk-sample' && container.HostConfig.NetworkMode === 'none' &&
        container.HostConfig.ReadonlyRootfs && container.Mounts.length === services.length && services.every((service) =>
          container.Mounts.some((mount) => mount.Type === 'volume' && mount.Name === `${owner.project}-${service}` &&
            mount.Destination === probePaths[service] && !mount.RW));
      if (!valid) throw new Error('bench_disk_probe_identity_mismatch');
      continue;
    }
    const service = services.find((item) => container.Name === `/${owner.project}-${item}`);
    if (!service || !labelsMatch(container.Config.Labels, owner) || container.Config.Labels['com.docker.compose.service'] !== service ||
      (owner.containers[service] && owner.containers[service] !== container.Id) ||
      container.Mounts.length !== 1 || container.Mounts[0]?.Type !== 'volume' ||
      container.Mounts[0]?.Name !== `${owner.project}-${service}` || container.Mounts[0]?.Destination !== dataPaths[service]) {
      throw new Error('bench_container_identity_mismatch');
    }
    const connections = Object.entries(container.NetworkSettings.Networks);
    if ((container.State.Running && connections.length !== 1) || connections.some(([name, value]) => name !== `${owner.project}-network` ||
      (network && value.NetworkID !== network.Id && (container.State.Running || value.NetworkID !== '')))) {
      throw new Error('bench_network_mapping_mismatch');
    }
    const portBindings = Object.entries(container.NetworkSettings.Ports ?? {}).flatMap(([key, bindings]) =>
      (bindings ?? []).map((binding) => ({ ...binding, key })));
    if (portBindings.some(({ HostIp, HostPort, key }) => service !== 'milvus' || key !== '19530/tcp' || HostIp !== '127.0.0.1' ||
      (owner.address !== undefined && owner.address !== `${HostIp}:${HostPort}`))) throw new Error('bench_port_mapping_mismatch');
  }
  for (const volume of volumes) {
    const service = services.find((item) => volume.Name === `${owner.project}-${item}`);
    if (!service || !labelsMatch(volume.Labels, owner) || volume.Labels['com.docker.compose.volume'] !== service) {
      throw new Error('bench_volume_identity_mismatch');
    }
  }
  if (network && (!labelsMatch(network.Labels, owner) || network.Labels['com.docker.compose.network'] !== 'default' ||
    (owner.networkId !== undefined && owner.networkId !== network.Id) ||
    Object.keys(network.Containers ?? {}).some((id) => !containers.some((c) => c.Id === id)))) {
    throw new Error('bench_network_identity_mismatch');
  }
  return { containers, volumes, network };
}

async function freePort(port: number): Promise<void> {
  if (port === 0) return;
  await new Promise<void>((resolve, reject) => {
    const server = createServer();
    server.once('error', () => reject(new Error('bench_endpoint_already_in_use')));
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => server.close((error) => {
      if (error) reject(new Error('bench_endpoint_unavailable'));
      else resolve();
    }));
  });
}

function validGroup(group: string): boolean {
  return /^[a-z][a-z0-9_]{1,63}$/u.test(group);
}

function physicalName(owner: Owner, group: string): string {
  if (!validGroup(group)) throw new Error('bench_unregistered_collection');
  return `${owner.database}_${group}`;
}

function collectionMarker(owner: Owner, name: string): string {
  const binding = createHash('sha256').update(`${owner.token}\0${name}`).digest('hex');
  return `ShopCare benchmark ${owner.runId} ${binding}`;
}

async function assertCollectionOwner(client: MilvusClient, owner: Owner, name: string): Promise<void> {
  const response = await client.describeCollection({ db_name: owner.database, collection_name: name });
  assertMilvus(response, 'bench_collection_ownership_unavailable');
  if ((response.collection_name || response.schema?.name) !== name || response.schema?.description !== collectionMarker(owner, name)) {
    throw new Error('bench_collection_identity_mismatch');
  }
}

function assertMilvus(response: unknown, code: string): void {
  if (!milvusStatusOk(response)) throw new Error(code);
}

async function usingClient<T>(address: string, database: string, username: string, password: string, call: (client: MilvusClient) => Promise<T>): Promise<T> {
  const { MilvusClient } = await import('@zilliz/milvus2-sdk-node');
  const client = new MilvusClient({ address, database, username, password, timeout: ADMIN_TIMEOUT_MS, maxRetries: 0, logLevel: 'silent' });
  try {
    await client.connectPromise;
    return await call(client);
  } finally {
    await client.closeConnection().catch(() => undefined);
  }
}

async function knownCollections(client: MilvusClient, database: string): Promise<string[]> {
  const response = await client.showCollections({ db_name: database });
  assertMilvus(response, 'bench_collection_listing_failed');
  return z.array(z.object({ name: z.string() })).parse(response.data).map(({ name }) => name);
}

async function knownDatabases(client: MilvusClient): Promise<string[]> {
  const response = await client.listDatabases();
  assertMilvus(response, 'bench_database_listing_failed');
  return z.array(z.string()).parse(response.db_names);
}

async function persistOwner(directory: string, owner: Owner, isNew = false): Promise<void> {
  const path = join(directory, ownerName);
  const content = `${JSON.stringify(owner, null, 2)}\n`;
  if (isNew) {
    await writeFile(path, content, { flag: 'wx', mode: 0o600, flush: true });
  } else {
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(temporary, content, { mode: 0o600, flush: true });
    await rename(temporary, path);
  }
}

const readerPrivileges = ['Search', 'DescribeCollection', 'ShowCollections', 'IndexDetail', 'GetLoadState', 'GetLoadingProgress'] as const;

async function initializeOwner(owner: Owner, access: Access, directory: string): Promise<void> {
  const address = owner.address!;
  await writeFile(join(directory, accessName), `${JSON.stringify(access)}\n`, { flag: 'wx', mode: 0o600, flush: true });
  owner.namespaceAttempted = true;
  await persistOwner(directory, owner);
  let lastFailure: unknown;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await usingClient(address, 'default', 'root', BOOTSTRAP_PASSWORD, async (root) => {
        if (!(await knownDatabases(root)).every((name) => name === 'default') || (await knownCollections(root, 'default')).length !== 0) {
          throw new Error('bench_database_preexisting');
        }
      });
      lastFailure = undefined;
      break;
    } catch (error) {
      if (error instanceof Error && error.message === 'bench_database_preexisting') throw error;
      lastFailure = error;
      await setTimeout(1000);
    }
  }
  if (lastFailure) throw new Error('bench_milvus_readiness_failed');
  await usingClient(address, 'default', 'root', BOOTSTRAP_PASSWORD, async (root) => {
    assertMilvus(await root.updateUser({ username: 'root', oldPassword: BOOTSTRAP_PASSWORD, newPassword: access.adminPassword }), 'bench_admin_rotation_failed');
  });
  await usingClient(address, 'default', 'root', access.adminPassword, async (root) => {
    assertMilvus(await root.createDatabase({ db_name: owner.database }), 'bench_create_database_failed');
    assertMilvus(await root.createRole({ roleName: 'bench_reader' }), 'bench_create_reader_role_failed');
    assertMilvus(await root.createUser({ username: 'bench_reader', password: access.readerPassword }), 'bench_create_reader_failed');
    assertMilvus(await root.addUserToRole({ username: 'bench_reader', roleName: 'bench_reader' }), 'bench_attach_reader_role_failed');
    for (const privilege of readerPrivileges) {
      assertMilvus(await root.grantPrivilegeV2({ role: 'bench_reader', privilege, db_name: owner.database, collection_name: '*' }), 'bench_reader_grant_failed');
    }
  });
  await usingClient(address, owner.database, 'bench_reader', access.readerPassword, async (reader) => {
    if ((await knownCollections(reader, owner.database)).length !== 0) throw new Error('bench_database_preexisting');
  });
  owner.initialized = true;
  await persistOwner(directory, owner);
}

async function assertMilvusContainer(docker: DockerCommand, owner: Owner): Promise<void> {
  const [container] = z.array(containerSchema).parse(json(await docker(['container', 'inspect', `${owner.project}-milvus`])));
  const bindings = container?.NetworkSettings.Ports?.['19530/tcp'];
  const binding = bindings?.[0];
  if (!container || !container.State.Running || !labelsMatch(container.Config.Labels, owner) || container.Id !== owner.containers.milvus ||
    bindings?.length !== 1 || !binding || `${binding.HostIp}:${binding.HostPort}` !== owner.address) throw new Error('bench_milvus_identity_mismatch');
}

function readContainerMemory(id: string): Promise<number> {
  const socketPath = localContext === 'desktop-linux' ? String.raw`\\.\pipe\dockerDesktopLinuxEngine` : '/var/run/docker.sock';
  return new Promise((resolve, reject) => {
    const failed = () => reject(new Error('bench_docker_memory_sample_failed'));
    const request = requestDockerSocket({ socketPath, method: 'GET', path: `/containers/${encodeURIComponent(id)}/stats?stream=0&one-shot=1` }, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        failed();
        return;
      }
      response.setEncoding('utf8');
      let body = '';
      response.on('data', (chunk: string) => {
        body += chunk;
        if (body.length > 1024 * 1024) response.destroy(new Error('bench_docker_memory_response_size'));
      });
      response.once('error', failed);
      response.once('end', () => {
        try {
          const stats = z.object({ id: z.literal(id), memory_stats: z.object({ usage: z.number().int().positive() }) }).parse(json(body));
          resolve(stats.memory_stats.usage);
        } catch {
          failed();
        }
      });
    });
    request.setTimeout(8_000, () => request.destroy(new Error('bench_docker_memory_timeout')));
    request.once('error', failed);
    request.end();
  });
}

function resourceFrame(method: string, readings: readonly { service: Service; bytes: number }[]): BenchDatabaseSample {
  return {
    sampledAt: new Date().toISOString(),
    method,
    components: Object.fromEntries(readings.map(({ service, bytes }) => [service, bytes])) as Record<Service, number>,
    totalBytes: readings.reduce((sum, { bytes }) => sum + bytes, 0)
  };
}

async function sampleMemory(owner: Owner): Promise<BenchDatabaseSample> {
  const readings = await Promise.all(services.map(async (service) => {
    const id = owner.containers[service];
    if (!id) throw new Error('bench_resource_identity_missing');
    return { service, bytes: await readContainerMemory(id) };
  }));
  return resourceFrame('Docker Engine one-shot memory_stats.usage including file cache; three owned containers in one concurrent frame', readings);
}

async function sampleDisk(docker: DockerCommand, owner: Owner): Promise<BenchDatabaseSample> {
  if (!owner.probeImageId) throw new Error('bench_disk_probe_identity_missing');
  // 先核验每个源卷，采样器只读挂载本次资源，且不会进入被测网络或容器。
  const resources = await ownedResources(docker, owner);
  if (resources.volumes.length !== services.length || resources.containers.some((c) => c.Name === `/${probeName(owner.project)}`)) {
    throw new Error('bench_disk_probe_scope_mismatch');
  }
  const mounts = services.flatMap((service) => ['--mount', `type=volume,source=${owner.project}-${service},target=${probePaths[service]},readonly`]);
  const output = await docker(['run', '--rm', '--name', probeName(owner.project), '--pull', 'never', '--network', 'none', '--read-only',
    '--cap-drop', 'ALL', '--cap-add', 'DAC_OVERRIDE', '--memory', '64m', '--cpus', '0.25', '--pids-limit', '32',
    '--label', `${projectLabel}=${owner.project}`, '--label', `${runLabel}=${owner.runId}`, '--label', `${tokenLabel}=${owner.token}`,
    '--label', 'io.shopcare.bench.role=disk-sample', ...mounts, '--entrypoint', 'du', owner.probeImageId,
    '-sk', ...services.map((service) => probePaths[service])], undefined, 60_000);
  const rows = output.split(/\r?\n/u).map((line) => line.trim().split(/\s+/u));
  const readings = services.map((service) => {
    const match = rows.find((line) => line[1] === probePaths[service]);
    const bytes = Number(match?.[0]) * 1024;
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error('bench_disk_sample_invalid');
    return { service, bytes };
  });
  return resourceFrame('du -sk in isolated no-network read-only probe; 1024-byte allocated blocks including data, index and metadata', readings);
}

function instanceMethods(identity: BenchInstance['identity'], docker: DockerCommand, owner: Owner, access: Access, directory: string): BenchInstance {
  const address = identity.address;
  async function withAdmin<T>(call: (client: MilvusClient) => Promise<T>): Promise<T> {
    await assertMilvusContainer(docker, owner);
    return usingClient(address, owner.database, 'root', access.adminPassword, call);
  }
  function registered(group: string): string {
    const name = physicalName(owner, group);
    if (!owner.collections.includes(name)) throw new Error('bench_unregistered_collection');
    return name;
  }
  return {
    identity,
    withAdmin,
    async registerCollection(group) {
      const name = physicalName(owner, group);
      if (owner.collections.includes(name)) throw new Error('bench_collection_preexisting');
      await withAdmin(async (client) => {
        if ((await knownCollections(client, owner.database)).includes(name)) throw new Error('bench_collection_preexisting');
      });
      owner.collections.push(name);
      await persistOwner(directory, owner);
      return name;
    },
    collectionDescription(group) {
      return collectionMarker(owner, registered(group));
    },
    readonlyTarget(group) {
      return { address, database: owner.database, username: 'bench_reader', password: access.readerPassword, physicalName: registered(group) };
    },
    async loadCollection(group) {
      const name = registered(group);
      await withAdmin(async (client) => {
        await assertCollectionOwner(client, owner, name);
        assertMilvus(await client.loadCollectionSync({ collection_name: name }), 'bench_collection_load_failed');
      });
    },
    async releaseCollection(group) {
      const name = registered(group);
      await withAdmin(async (client) => {
        await assertCollectionOwner(client, owner, name);
        assertMilvus(await client.releaseCollection({ collection_name: name }), 'bench_collection_release_failed');
      });
    },
    async deleteCollection(group) {
      const name = registered(group);
      await withAdmin(async (client) => {
        if ((await knownCollections(client, owner.database)).includes(name)) {
          await assertCollectionOwner(client, owner, name);
          assertMilvus(await client.dropCollection({ collection_name: name }), 'bench_collection_cleanup_failed');
          if ((await knownCollections(client, owner.database)).includes(name)) throw new Error('bench_collection_cleanup_incomplete');
        }
      });
    },
    sampleMemory: () => sampleMemory(owner),
    sampleDisk: () => sampleDisk(docker, owner)
  };
}

/** 先验证本地 daemon、空身份和回环端点，再创建本次专用栈。 */
export async function startBenchInstance(request: InstanceRequest, dependencies: InstanceDependencies = {}): Promise<BenchInstance> {
  const { runId, runDirectory } = request;
  const { project, database, port } = validateBenchInstanceRequest(request);
  const { docker, daemon } = await dockerIdentity(dependencies.docker ?? runDocker);
  if (daemon.NCPU < 8 || daemon.MemTotal < 10 * (1024 ** 3)) throw new Error('bench_docker_resource_budget_unavailable');
  const existing = await resourcesFor(docker, project);
  if (Object.values(existing).some((items) => items.length > 0)) throw new Error('bench_project_preexisting');
  await freePort(port);
  const images = await Promise.all(services.map(async (service) => {
    const tag = imageTags[service];
    const image = z.object({ Id: z.string(), RepoDigests: z.array(z.string()).nullable() }).parse(
      json(await docker(['image', 'inspect', tag, '--format', '{{json .}}']))
    );
    return { service, tag, id: image.Id, digests: image.RepoDigests ?? [] };
  }));
  const owner: Owner = {
    version: 1,
    runId,
    project,
    token: randomBytes(16).toString('hex'),
    daemonId: daemon.ID,
    context: localContext,
    pid: process.pid,
    requestedPort: port,
    database,
    namespaceAttempted: false,
    initialized: false,
    containers: {},
    collections: []
  };
  await persistOwner(runDirectory, owner, true);
  const envPath = join(runDirectory, 'compose.env');
  await writeFile(envPath, '', { flag: 'wx', mode: 0o600 });
  await docker(['compose', '--env-file', envPath, '-f', composeFile, '-p', project, 'up', '--detach', '--pull', 'never', '--wait', '--wait-timeout', '250'], {
    BENCH_RUN: runId,
    BENCH_PROJECT: project,
    BENCH_TOKEN: owner.token,
    BENCH_PORT: String(port),
    BENCH_MINIO_USER: randomBytes(12).toString('hex'),
    BENCH_MINIO_PASSWORD: randomBytes(24).toString('hex')
  }, 270_000);
  const resources = await ownedResources(docker, owner);
  if (resources.containers.length !== services.length || resources.volumes.length !== services.length || !resources.network) {
    throw new Error('bench_instance_incomplete');
  }
  const milvus = resources.containers.find((item) => item.Name === `/${project}-milvus`);
  const binding = milvus?.NetworkSettings.Ports?.['19530/tcp'];
  const actualPort = Number(binding?.[0]?.HostPort);
  if (binding?.length !== 1 || binding[0]?.HostIp !== '127.0.0.1' || !Number.isInteger(actualPort) || actualPort <= 0 || actualPort > 65_535 ||
    (port !== 0 && port !== actualPort)) throw new Error('bench_port_mapping_mismatch');
  const identityResources = images.map(({ service, id, tag, digests }) => {
    const container = resources.containers.find((item) => item.Name === `/${project}-${service}`);
    const budget = expectedResources[service];
    if (!container?.State.Running || container.Image !== id || container.HostConfig.Memory !== budget.memory ||
      container.HostConfig.NanoCpus !== budget.cpu * 1e9) {
      throw new Error('bench_image_or_resource_constraint_mismatch');
    }
    owner.containers[service] = container.Id;
    return {
      service,
      containerId: container.Id,
      volume: `${project}-${service}`,
      imageId: id,
      image: tag,
      digests,
      cpuLimit: container.HostConfig.NanoCpus / 1e9,
      memoryBytes: container.HostConfig.Memory
    };
  });
  owner.networkId = resources.network.Id;
  owner.probeImageId = images.find(({ service }) => service === 'milvus')?.id;
  owner.address = `127.0.0.1:${actualPort}`;
  await persistOwner(runDirectory, owner);
  const access = { adminPassword: randomBytes(24).toString('hex'), readerPassword: randomBytes(24).toString('hex') };
  await initializeOwner(owner, access, runDirectory);
  const identity = {
    address: owner.address,
    database,
    project,
    runId,
    daemonId: daemon.ID,
    dockerContext: localContext,
    resources: identityResources,
    networkId: owner.networkId,
    minimumIndexedSegmentRows: 1
  };
  return instanceMethods(identity, docker, owner, access, runDirectory);
}

async function verifyDatabaseCleanup(owner: Owner, directory: string): Promise<void> {
  if (!owner.namespaceAttempted) return;
  const access = accessSchema.parse(json(await readFile(join(directory, accessName), 'utf8')));
  const verified = async (password: string) => usingClient(owner.address!, 'default', 'root', password, async (client) => {
    const databases = await knownDatabases(client);
    if (databases.some((database) => database !== 'default' && database !== owner.database) || (await knownCollections(client, 'default')).length !== 0) {
      throw new Error('bench_cleanup_unregistered_namespace');
    }
    if (databases.includes(owner.database)) {
      const existing = await knownCollections(client, owner.database);
      if (existing.some((name) => !owner.collections.includes(name))) throw new Error('bench_cleanup_unregistered_collection');
      for (const name of existing) await assertCollectionOwner(client, owner, name);
    }
  });
  try {
    await verified(access.adminPassword);
  } catch (error) {
    if (owner.initialized || (error instanceof Error && error.message.startsWith('bench_cleanup_unregistered_'))) throw error;
    await verified(BOOTSTRAP_PASSWORD);
  }
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** 删除已登记、当前 daemon 上可重新证明归属的精确资源。缺身份或同栈哨兵时保留实物。 */
export async function cleanupBenchInstance(request: InstanceRequest, dependencies: InstanceDependencies = {}) {
  const { runDirectory, runId } = request;
  const expected = validateBenchInstanceRequest(request);
  let owner: Owner;
  try {
    owner = ownerSchema.parse(json(await readFile(join(runDirectory, ownerName), 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'absent' as const, runId, removed: [] };
    throw new Error('bench_cleanup_manifest_invalid');
  }
  if (owner.runId !== runId || owner.project !== expected.project || owner.database !== expected.database || owner.context !== localContext ||
    owner.collections.some((name) => !name.startsWith(`${owner.database}_`) || !validGroup(name.slice(owner.database.length + 1)))) {
    throw new Error('bench_cleanup_manifest_identity_mismatch');
  }
  if (owner.pid !== process.pid && processExists(owner.pid)) throw new Error('bench_cleanup_run_active');
  const { docker, daemon } = await dockerIdentity(dependencies.docker ?? runDocker);
  if (owner.daemonId !== daemon.ID) throw new Error('bench_cleanup_daemon_mismatch');
  const resources = await ownedResources(docker, owner);
  if (owner.namespaceAttempted && (resources.containers.length > 0 || resources.volumes.length > 0 || resources.network)) {
    const liveMilvus = resources.containers.some((container) => container.Id === owner.containers.milvus && container.State.Running);
    if (liveMilvus) {
      await assertMilvusContainer(docker, owner);
      await verifyDatabaseCleanup(owner, runDirectory);
      owner.cleanupVerifiedAt = new Date().toISOString();
      await persistOwner(runDirectory, owner);
    } else if (!owner.cleanupVerifiedAt) {
      throw new Error('bench_cleanup_database_evidence_unavailable');
    }
  }
  const removed: string[] = [];
  const containers = resources.containers.map(({ Id }) => Id);
  const volumes = resources.volumes.map(({ Name }) => Name);
  // 已完成归属预检后使用不可变的容器、网络 ID。卷在移除前重新验证 labels。
  for (const container of resources.containers) {
    await docker(['container', 'rm', '--force', container.Id]);
    removed.push(container.Name.slice(1));
  }
  if (resources.network) {
    await docker(['network', 'rm', resources.network.Id]);
    removed.push(resources.network.Name);
  }
  for (const volume of resources.volumes) {
    const [actual] = z.array(storageSchema).parse(json(await docker(['volume', 'inspect', volume.Name])));
    if (!actual || !labelsMatch(actual.Labels, owner) || actual.Name !== volume.Name) throw new Error('bench_volume_identity_mismatch');
    await docker(['volume', 'rm', volume.Name]);
    removed.push(volume.Name);
  }
  const remaining = await resourcesFor(docker, owner.project);
  if (Object.values(remaining).some((items) => items.length > 0)) throw new Error('bench_cleanup_incomplete');
  await unlink(join(runDirectory, accessName)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  return {
    status: removed.length > 0 ? 'cleaned' as const : 'already_cleaned' as const,
    runId,
    removed,
    remaining,
    containers,
    volumes,
    network: resources.network?.Id
  };
}
