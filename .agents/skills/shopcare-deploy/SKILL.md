---
name: shopcare-deploy
description: 部署 ShopCare 到既有腾讯云 Docker Compose 主机，或检查连接、发布版本、验证备案页脚、按指定恢复点回滚。用户说“部署最新版本”“更新线上”“检查部署”时使用。仅询问状态时只读，普通 Git 提交、推送与本地启动不触发发布。
---

# ShopCare 线上部署

## 确定范围

先确认用户要的是检查、更新还是回滚。只有明确要求更新线上才切换服务。授权一次部署不包含推送本机未提交代码、改 DNS、换证书、开放端口、切换访问模式或发起计费问答。明确指定的版本、目标或配置优先。身份、版本或数据安全无法核实时，暂停对应操作，说明影响。

从仓库根目录工作。对照 [部署配置](../../../docs/guides/configuration.md)、[Compose](../../../docker-compose.yml)、[镜像](../../../Dockerfile) 和 [向量挂载说明](../../../docs/architecture/policy-vectors.md)。服务器现有配置决定实际启用的能力。每次重新核对，别用示例文件替换线上配置。

## 一、核验连接与候选

- 从当前仓库的 Git 私有目录读取 `shopcare-deploy.json`，只存主机公钥指纹 fingerprint、用户名 user、远端目录 directory 和密钥文件名 identity。主机记录使用本机已忽略的 `reports/shopcare-deploy.known_hosts`。新工作区缺记录时，请部署者从可信控制台确认目标和指纹，独立核对主机公钥后再配置。不要在仓库内提交连接资料、身份文件或配置副本。目标变化、指纹不符或配置不可信时停止连接。
- 下列 PowerShell 仅检查状态。SSH 与 SCP 都复用同一组选项。私钥只在本机使用，禁用代理转发。不要把本地配置当作命令执行。

```powershell
$ErrorActionPreference = 'Stop'
$profilePath = git rev-parse --git-path shopcare-deploy.json
if ($LASTEXITCODE -ne 0) { throw '请切换到部署仓库' }
$site = Get-Content -Raw -LiteralPath $profilePath | ConvertFrom-Json
if ($site.user -cnotmatch '^[a-z_][a-z0-9_-]*$' -or $site.identity -cnotmatch '^[a-zA-Z0-9_-]+$' -or $site.directory -cnotmatch '^(/[a-zA-Z0-9_-]+)+$') { throw '核对本地配置' }
$known = 'reports/shopcare-deploy.known_hosts'
$records = @(Get-Content -LiteralPath $known | Where-Object { $_ -match '\S' })
if ($records.Count -ne 1 -or $records[0] -notmatch '^([0-9.]+) ssh-ed25519 [A-Za-z0-9+/=]+$') { throw '核对部署目标' }
$address = $Matches[1]
$fingerprint = ssh-keygen -lf $known
if ($LASTEXITCODE -ne 0 -or !$site.fingerprint -or ($fingerprint -split ' ')[1] -cne $site.fingerprint) { throw '主机指纹不符' }
$options = @('-o','BatchMode=yes','-o','ConnectTimeout=10','-o','StrictHostKeyChecking=yes','-o',"UserKnownHostsFile=$known",'-o','IdentitiesOnly=yes','-o','ForwardAgent=no','-i',"$HOME/.ssh/$($site.identity)")
$target = "$($site.user)@$address"
$dir = $site.directory
ssh @options $target "cd $dir && git -c safe.directory=$dir status -sb && docker compose ls && df -h $dir"
```

- “最新”指 GitHub `jimchou-h/shopcare-agent` 的 `main`。查远端完整 SHA 和对应 CI 状态，记录仓库和线上 HEAD。Git 代理失效可单次用 `git -c http.proxy= ls-remote origin refs/heads/main` 或 GitHub 提交 API 交叉核验。CI 未核实须说明，已知阻塞失败先查原因。线上已是目标且配置、运行镜像均相符时直接验收。
- 确认实际部署路径、Compose 项目名、服务、挂载、健康、剩余空间和工作树差异。跨属主时仅对该路径按命令设置 safe.directory。对照服务器 Dockerfile 的 npm/pnpm 镜像源和 Compose 本地覆写。与待发布文件冲突时停下，保留原改动。从现有容器标签、部署记录和端口映射核对实际 --env-file、覆盖文件顺序、APP_PORT 和内置或外部 Redis。下文 .env 和 3000 为当前示例，验证、切换和回滚均复用实际启动参数。只读必要的非敏感配置，不展示 .env、完整 inspect 或展开后的 Compose 配置。

## 二、备份与隔离构建

1. 在受保护的仓外目录或既有 `backups/` 下用 `umask 077` 和 `mktemp -d` 建唯一恢复点。保存旧 HEAD、Dockerfile、Compose 文件与覆盖项、权限 600 的 .env 副本、每个运行容器的实际镜像 ID 和唯一 rollback 标签。确认当前数据卷路径，用 SQLite 在线 `.backup` 复制 shopcare.sqlite，验证副本 `PRAGMA integrity_check` 为 ok。不要直接复制仍在 WAL 写入的单个数据库文件。涉及迁移时先安排短暂维护窗口。候选验完后，先停止 app 接收请求，待在途操作结束再停 orders-mcp，确认无其他写入者后另取并校验最终备份。失败时先按原配置启动旧服务，禁止带病切换。
2. 首选服务器 fetch。服务器连不上 GitHub 时，本地核实源提交和目标都存在、旧版是目标祖先，且本地 main 等于已确认的远端 SHA，才能用 `git bundle create <文件> <线上SHA>..main`，用同一 SSH 选项经 SCP 传至私有目录。服务器执行 `git bundle verify`、`git fetch --no-tags <包> refs/heads/main`，比对 FETCH_HEAD 全长 SHA 和祖先关系。禁止上传工作树、.env 或私钥。
3. 用 `git archive <目标SHA>` 解到独立空构建目录，确保管道两侧成功。私有父目录保持 700，**解包子进程使用 umask 022**。上次 077 解包造成 node 用户无法读取 package.json 和 content。仅保留已核对的服务端镜像源调整。不要从含备份的线上工作树直接构建。用唯一候选标签，先不覆盖 `shopcare-agent:local`。构建失败保留旧容器。
4. 在网络隔离的临时容器中以镜像默认用户读取包清单与公开政策，用可写的数据库副本运行 `dist/server/db/database.js` 的 `openDatabase` 两次，核对迁移版本、完整性、重新打开结果。用预置模式、内存库和合成 MCP 配置验证 /healthz、/、/agent。临时容器不得挂载正式读写卷。若镜像权限不对，修正构建目录后重建，保持非 root 运行。

## 三、切换与验收

如授权采用[本地 BGE 覆盖](../../../docs/guides/local-embedding.md#在容器中使用本地编码)，先核对同版隔离验收、候选镜像 ID、模型四文件、独立发布摘要和合并后的 app 挂载。用严格预检命令确认就绪，再按原项目只重建 app。问答需核对出处与实际索引来源。预存恢复参数可直接启动旧 app，即使候选覆盖文件无法解析也能恢复。

- 从当前 .env 生成权限 600 的候选文件，只更新 SERVICE_VERSION 和本次获授权的字段，保留原备案号 ICP_FILING_NUMBER、访问模式、预算、追踪、向量路径、缓存与凭证。复查未发生并行修改。用新 Compose 和候选环境执行 `config --quiet` 并仅核对必要字段，备份和工具密钥不得进入构建上下文。
- 目标仍匹配时在服务器执行 `git merge --ff-only <目标SHA>`，原子替换候选环境文件，给验过的镜像打上 Compose 使用的标签。复用现有项目名、配置文件、profile 和卷。仅使用 Compose 内置 Redis 时加 cache profile，例如 `docker compose --profile cache up -d --no-build --pull never --wait --wait-timeout 80 orders-mcp app`，使用外部 Redis 或无缓存时去掉缓存 profile，保留原有其他 profile。仅调整已支持的页脚配置时只重建 app。禁止 down -v、清理卷或重置工作树。
- 检查 app 与 orders-mcp 健康且镜像 ID 正确，缓存按原配置运行，SQLite quick_check 和迁移版本正确。核对 `127.0.0.1:<实际映射端口>/healthz` 和实际反代入口。沿用实际配置的站点入口和协议。公网检查首页、/index.html、/agent、JS 和 CSS 返回 200，配置备案号时核对每页出现一次且链接 https://beian.miit.gov.cn/ 。不要把环境变量存在当成 Langfuse 已收到数据，也不要把静态页健康当成真实模型对话通过。
- 报告目标与实际 SHA、恢复点、入口、健康、配置差异、未验范围。清理仅限本次创建的临时资源，保留可用备份。

## 四、失败处理

切换前失败直接停止，不动在线服务。切换后失败先核对容器和反代错误，避免重复迁移。确认旧版兼容当前数据库时，使用恢复点的旧 Compose、原项目名、原卷、旧环境和镜像标签恢复服务并重验，记录实际运行版本与工作树差异。数据库不兼容或存在切换后新增数据时，暂停相关写入，先保存故障现场并说明可能损失，获得明确授权后才恢复数据。不得用旧库直接覆盖新增业务数据。
