# AI 应用生成器

把自然语言需求变成可以在浏览器里实际操作的应用。工作台保存项目、版本和验收证据。每个通过验收的版本都可以预览、下载源码和继续修改。

## 本机启动

Linux 需要 Bash、Node.js 24、npm、`flock`（通常由 `util-linux` 提供）和已运行的本机 Linux Docker Engine。首次安装依赖和下载隔离镜像需要联网。当前账号应能直接运行 `docker info`。

在源码仓库运行一条命令即可构建并启动：

```bash
bash scripts/deploy-linux.sh
```

打开 [本机工作台](http://127.0.0.1:4178/)。工作台和预览都绑定回环地址。预览使用 `http://localhost:4179/`，通过工作台签发的票据打开。按 Ctrl+C 停止服务。重新运行同一命令会保留数据。

| 设置 | 默认值 | 用途 |
| --- | --- | --- |
| `APP_GENERATION_DATA` | 仓内 `data/local` | 运行、项目、版本和模型设置的持久化目录 |
| `APP_GENERATION_WEB_PORT` | `4178` | 工作台端口 |
| `APP_GENERATION_PREVIEW_PORT` | `4179` | 预览端口 |
| `APP_GENERATION_WEB_ORIGIN` | `http://127.0.0.1:<工作台端口>` | 浏览器访问工作台的来源 |
| `APP_GENERATION_PREVIEW_ORIGIN` | `http://localhost:<预览端口>` | 浏览器访问预览的来源 |
| `APP_GENERATION_APPSPEC` | `1` | 启用规格与扩展生成路径 |

跨仓库更新时，指定同一个绝对数据目录。端口冲突时，选择两个空闲端口。运行中的实例需先停止，再启动新版。

```bash
APP_GENERATION_DATA="$HOME/.local/share/ai-app-generator" \
APP_GENERATION_WEB_PORT=4278 APP_GENERATION_PREVIEW_PORT=4279 \
bash scripts/deploy-linux.sh
```

其他平台可手动启动。使用 Node.js 24 和本机 Docker，在源码仓库依次运行：

```sh
npm ci
npm run build
docker build -f infra/Dockerfile.job -t app-generation-job:local .
npm start
```

## VPS 反向代理

### 单公网 IP

使用两个不同的 HTTPS 端口，例如 `8444` 做工作台，`8445` 做应用预览。两端使用覆盖这个 IP 的同一张受信任证书。先配置[邀请码](#邀请码登录)，再启动应用。

```bash
APP_GENERATION_SINGLE_IP=1 \
APP_GENERATION_WEB_ORIGIN=https://203.0.113.10:8444 \
APP_GENERATION_PREVIEW_ORIGIN=https://203.0.113.10:8445 \
APP_GENERATION_INVITES_FILE="$PWD/data/appgen-invites.json" \
bash scripts/deploy-linux.sh
```

把 [Nginx 配置示例](infra/nginx-single-ip.conf.example) 中的 IP、端口和证书路径换成部署值。仅公开两个 HTTPS 端口。工作台会话 Cookie 只匹配 `/appgen-api/`，预览网关仅转发 `/p/`，并移除 Cookie 和认证头。评委只需要工作台链接。IP 证书应配置自动续期。

### 独立主机名

为工作台和预览准备两个不同的域名及有效的 HTTPS 证书。两个域名可以指向同一个公网 IP。应用仍监听 `127.0.0.1`，由 Nginx 把两个域名分别转发到相应端口。公网配置必须同时使用两个 HTTPS 来源。

```bash
APP_GENERATION_WEB_ORIGIN=https://app.example.com \
APP_GENERATION_PREVIEW_ORIGIN=https://preview.example.com \
APP_GENERATION_WEB_PORT=4278 APP_GENERATION_PREVIEW_PORT=4279 \
APP_GENERATION_INVITES_FILE="$PWD/data/appgen-invites.json" \
bash scripts/deploy-linux.sh
```

按实际域名、证书路径和端口调整下列 Nginx 虚拟主机，保留请求的 `Host` 和 `Origin`。两个域名使用默认的 `443` 端口时，来源地址省略 `:443`。

```nginx
server {
    listen 443 ssl;
    server_name app.example.com;
    ssl_certificate /path/to/app/fullchain.pem;
    ssl_certificate_key /path/to/app/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:4278;
        proxy_set_header Host $http_host;
        proxy_set_header Origin $http_origin;
        proxy_set_header X-Forwarded-For $remote_addr;
    }
}

server {
    listen 443 ssl;
    server_name preview.example.com;
    ssl_certificate /path/to/preview/fullchain.pem;
    ssl_certificate_key /path/to/preview/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:4279;
        proxy_set_header Host $http_host;
        proxy_set_header Origin $http_origin;
    }
}
```

如果需要以 `http://<公网 IP>/` 作为入口，在该 IP 现有的 HTTP 虚拟主机中配置固定跳转。仅在该 IP 的现有站点允许更改入口时启用；表单和 API 由 HTTPS 工作台承载。

```nginx
server {
    listen 80;
    server_name 203.0.113.10;
    return 302 https://app.example.com/;
}
```

[Nginx HTTPS 文档](https://nginx.org/en/docs/http/configuring_https_servers.html) · [Nginx 反向代理文档](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_set_header)

## 配置模型

工作台可在没有 API Key 的情况下启动。使用邀请码进入工作台后，先保存并检测 Key，再设定可用的默认模型，才能新建项目。已有项目仍可回访。

1. 打开工作台的模型设置，为 DeepSeek API Key 填写便于识别的名称并保存。
2. 检测 Key。工作台显示是否连通，并加载该 Key 可用的模型。失效或受限的 Key 可以重新检测。
3. 选择模型后再提交生成需求。页面显示名称、可用模型和连接状态，Key 原文由服务端保管。

模型选择应用于此后提交的任务。遇到 Key 失效或限额时，在同一工作台内尝试支持同一模型的其他可用 Key。匿名本机模式的 Key 跟随浏览器会话，会话自创建起有效七天。会话到期后，旧 Key 停止使用并由后台回收。更换浏览器、清除工作台 Cookie 或会话到期后，需要重新配置 Key。

## 邀请码登录

公网工作台要求先配置邀请码。工作台显示一个邀请码输入框。项目方可以在不同浏览器使用同一个码，进入同一项目方工作台。评委使用评委码后得到独立浏览器工作台，互相看不到项目和 Key。评委工作台会话有效七天，主动退出后再次登录会开启新工作台。

部署人在终端输入两个不同的邀请码，配置文件保存带随机盐的校验摘要。

```bash
mkdir -p data
read -rsp '项目方邀请码 ' owner_code; printf '\n'
read -rsp '评委邀请码 ' reviewer_code; printf '\n'
APPGEN_OWNER_CODE="$owner_code" APPGEN_REVIEWER_CODE="$reviewer_code" \
  node -e 'process.stdout.write(JSON.stringify({owner:process.env.APPGEN_OWNER_CODE,reviewer:process.env.APPGEN_REVIEWER_CODE}))' \
  | node scripts/configure-invites.mjs data/appgen-invites.json
unset owner_code reviewer_code
APP_GENERATION_INVITES_FILE="$PWD/data/appgen-invites.json" bash scripts/deploy-linux.sh
```

项目方 Key 保存在固定工作台，退出后重新登录仍可使用。评委 Key 随各自工作台会话到期回收。部署到公网时使用 HTTPS 和独立预览来源。

已有本机设置也可通过 `DEEPSEEK_API_KEY` 环境变量继续使用。Key 可在 [DeepSeek 开放平台](https://platform.deepseek.com/api_keys) 管理。模型由 [DeepSeek 模型列表接口](https://api-docs.deepseek.com/api/list-models/) 加载，生成 Agent 使用 [Responses API](https://api-docs.deepseek.com/api/create-response/)。

## 试用生成器

1. 创建项目，用一句话描述要做的事。例如「做一个摄氏温度转华氏温度的网页工具」或「我想做一个 PPT 工具」。
2. 查看 Agent 给出的澄清建议或规格草案，补充关键要求并确认。工作台显示梳理需求、生成、构建、检查和提交进度。
3. 在预览里操作实际生成的应用。通过验收后，可以打开该版本的源码和验收结果。
4. 从已有版本发起后续修改。先前通过验收的版本仍可回访。项目归档支持恢复。

## 工程与边界

| 位置 | 作用 |
| --- | --- |
| `web/` | React 工作台和模型设置 |
| `server/` | 项目 API、模型接入、生成任务、版本存储与隔离预览 |
| `server/runner/appspec/` | 规格目录、编译与局部扩展 |
| `infra/` | 隔离构建镜像和 Chromium 沙箱策略 |
| `scripts/` | 本机启动、Linux 部署与验证 |

Agent 编排复用 OpenAI Agents SDK。宿主根据已确认的行为选择规格组合、局部扩展或整应用源码。构建和 Chromium 验收使用固定镜像，运行于无网络、非 root、只读根文件系统的容器中。应用预览使用独立来源，与工作台项目数据和模型 Key 隔离。应用的状态与持久化能力以实际生成的规格和当前运行环境为准。旧运行可依赖原有镜像 ID，保留需要接续的隔离镜像。

浏览器验证采用 [Playwright 容器 seccomp 配置](https://github.com/microsoft/playwright/blob/v1.65.1/utils/docker/seccomp_profile.json)。项目状态使用本机 SQLite 和按摘要保存的产物。备份时同时保留完整数据目录及其访问权限。

## 验证命令

- `npm run check:storage` 验证本地仓储和版本状态。
- `npm run check:model-settings` 验证 Key 保存、状态、工作台隔离、模型选择和故障切换。该检查使用测试数据。
- `npm run check:invite-access` 在安装了 Chrome 的环境中验证邀请码登录、退出、项目方跨浏览器回访和评委隔离。
- `npm run check:appspec -- <Docker 镜像 ID>` 验证规格编译和隔离浏览器交互。Linux 部署日志的 Docker 输出提供镜像 ID，也可从本机 Docker 查询。
- `npm run check:model` 和 `npm run check:generation` 使用真实 DeepSeek API 和合成需求验证模型工具与生成，需要设置 `DEEPSEEK_API_KEY`。
- `npm run check:local`、`npm run check:recovery`、`npm run check:clarification` 在隔离数据目录运行工作台旅程，使用固定本机端口。运行前检查端口空闲。
