import { resolve } from 'node:path';
import { z } from 'zod';
import { loadLocalEnv } from '../../config.js';
import { loadPolicyIndex } from '../corpus/build.js';
import {
  createSiliconFlowEmbeddings,
  DEFAULT_EMBEDDING_DIMENSIONS,
  DEFAULT_EMBEDDING_MODEL
} from '../vector.js';
import { buildAndPublishPolicyVectors } from './build.js';
import { verifyPolicyVectorFile } from './verify.js';
import {
  POLICY_VECTOR_ERROR_CODES,
  PolicyVectorError,
  type PolicyVectorErrorCode
} from './types.js';

/** argv 是外部输入：先收成普通对象，再用 schema 解析为已知形状。 */
const argvSchema = z
  .object({
    mode: z.enum(['build', 'verify']),
    file: z.string().trim().min(1)
  })
  .strict();

type ParsedArgv = z.infer<typeof argvSchema>;

/** 空字符串按未配置处理，避免离线校验被无关环境变量的空值挡住。 */
const optionalSetting = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().min(1).optional()
);

/** 服务端模型配置无需密钥即可读取；维度沿用在线适配器的首版默认值。 */
const envSchema = z.object({
  SILICONFLOW_API_KEY: optionalSetting,
  EMBEDDING_MODEL: optionalSetting
});

function fail(code: PolicyVectorErrorCode, message: string): never {
  throw new PolicyVectorError(code, message);
}

function parseArgv(argv: readonly string[]): ParsedArgv {
  if (argv.length !== 2) {
    fail(POLICY_VECTOR_ERROR_CODES.invalidArguments, '用法：--output <file> 或 --verify <file>');
  }
  const [flag, file] = argv;
  let mode: 'build' | 'verify' | undefined;
  if (flag === '--output') mode = 'build';
  else if (flag === '--verify') mode = 'verify';
  if (!mode) {
    fail(POLICY_VECTOR_ERROR_CODES.invalidArguments, '只支持 --output 或 --verify');
  }
  const parsed = argvSchema.safeParse({ mode, file });
  if (!parsed.success) {
    fail(POLICY_VECTOR_ERROR_CODES.invalidArguments, '命令参数不合法');
  }
  return parsed.data;
}

function currentIndex() {
  return loadPolicyIndex(resolve(process.cwd(), 'content'));
}

async function build(file: string): Promise<void> {
  // 构建是一次性发布操作，允许读取部署方本地 .env；校验路径绝不加载凭证。
  loadLocalEnv(resolve(process.cwd(), '.env'));
  const env = envSchema.parse(process.env);
  if (!env.SILICONFLOW_API_KEY) {
    fail(POLICY_VECTOR_ERROR_CODES.missingApiKey, '构建需要服务端 SILICONFLOW_API_KEY');
  }
  const client = createSiliconFlowEmbeddings({
    apiKey: env.SILICONFLOW_API_KEY,
    ...(env.EMBEDDING_MODEL ? { model: env.EMBEDDING_MODEL } : {})
  });
  const report = await buildAndPublishPolicyVectors({
    index: currentIndex(),
    client,
    outputPath: resolve(process.cwd(), file)
  });
  process.stdout.write(`${JSON.stringify({ ok: true, ...report })}\n`);
}

function verify(file: string): void {
  const env = envSchema.parse(process.env);
  const result = verifyPolicyVectorFile(resolve(process.cwd(), file), currentIndex(), {
    expected: {
      model: env.EMBEDDING_MODEL ?? DEFAULT_EMBEDDING_MODEL,
      dimensions: DEFAULT_EMBEDDING_DIMENSIONS
    }
  });
  // 命令行只输出核验摘要：不外显向量值、正文或凭证，完整制品仅供 1.2 内存中加载。
  const summary = result.ok
    ? {
        ok: true as const,
        corpusVersion: result.artifact.corpusVersion,
        corpusFingerprint: result.artifact.corpusFingerprint,
        inputDigest: result.artifact.inputDigest,
        provider: result.artifact.provider,
        model: result.artifact.model,
        dimensions: result.artifact.dimensions,
        count: result.artifact.count
      }
    : { ok: false as const, code: result.code, reasons: result.reasons };
  process.stdout.write(`${JSON.stringify(summary)}\n`);
  if (!result.ok) {
    process.exitCode = 1;
  }
}

/** CLI 唯一入口：成功输出脱敏 JSON，失败只写稳定原因码与脱敏信息。 */
export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  try {
    const parsed = parseArgv(argv);
    if (parsed.mode === 'build') {
      await build(parsed.file);
    } else {
      verify(parsed.file);
    }
  } catch (error) {
    const known = error instanceof PolicyVectorError;
    const code = known ? error.code : POLICY_VECTOR_ERROR_CODES.ioFailed;
    const message = known ? error.message : '命令执行失败';
    process.stderr.write(`${JSON.stringify({ ok: false, code, message })}\n`);
    process.exitCode = 1;
  }
}

main();
