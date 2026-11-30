#!/usr/bin/env bash
set -euo pipefail
set +x
umask 077
legacy_key=${DEEPSEEK_API_KEY:-}
unset DEEPSEEK_API_KEY OPENAI_API_KEY

fail() {
  printf '部署失败：%s\n' "$*" >&2
  exit 1
}

[[ ${OSTYPE:-} == linux* ]] || fail '请在 Linux 上运行此命令。'
for command in node npm docker flock; do
  command -v "$command" >/dev/null || fail "请先安装 $command。"
done
[[ $(node -p 'process.versions.node.split(".")[0]') == 24 ]] || fail '需要 Node.js 24。'

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
cd -- "$root"
exec 8<"$root"
flock -n 8 || fail '这个目录已有部署或运行实例。请先停止该实例。'

if ! endpoints=$(node --input-type=module -e '
  import { localEnvironmentModel, webListenPort, previewListenPort } from "./server/config.mjs";
  console.log([webListenPort, previewListenPort, Number(localEnvironmentModel)].join("\n"));
'); then
  fail '请检查工作台和预览的地址及监听端口配置。'
fi
mapfile -t endpoints <<< "$endpoints"

docker_endpoint=${DOCKER_HOST:-}
if [[ -z $docker_endpoint || -n ${DOCKER_CONTEXT:-} ]]; then
  docker_endpoint=$(docker context inspect --format '{{.Endpoints.docker.Host}}') || fail '无法读取 Docker context。'
fi
[[ $docker_endpoint == unix:///* ]] || fail '请切换到使用 Unix socket 的本机 Docker context。'
[[ $(docker info --format '{{.OSType}}') == linux ]] || fail '无法连接本机 Linux Docker Engine。'

if ! node --input-type=module - "${endpoints[0]}" "${endpoints[1]}" <<'NODE'
import { createServer } from 'node:net';
for (const port of process.argv.slice(2).map(Number)) {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject).listen(port, '127.0.0.1', resolve);
  }).catch((error) => {
    console.error(`端口 ${port} 无法绑定（${error.code}）。`);
    process.exit(1);
  });
  await new Promise((resolve) => server.close(resolve));
}
NODE
then
  fail '选择其他端口后重试。当前服务保持运行。'
fi

data=${APP_GENERATION_DATA:-"$root/data/local"}
mkdir -p -- "$data"
data=$(cd -- "$data" && pwd -P)
case "$data" in
  "$root"|"$root/dist"|"$root/dist/"*|"$root/node_modules"|"$root/node_modules/"*)
    fail '数据目录不能是仓库根目录或构建、安装时会重建的目录。'
    ;;
esac
exec 9<"$data"
flock -n 9 || fail '该数据目录已被另一个部署实例使用。'

export APP_GENERATION_DATA="$data"
export APP_GENERATION_APPSPEC=${APP_GENERATION_APPSPEC:-1}

launcher_pid=
iid_file=$(mktemp)
cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [[ -n $launcher_pid ]] && kill -0 "$launcher_pid" 2>/dev/null; then
    kill -TERM "$launcher_pid" 2>/dev/null || true
    wait "$launcher_pid" 2>/dev/null || true
  fi
  rm -f -- "$iid_file"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

npm ci --include=dev --no-audit --no-fund
npm run build
docker build --file infra/Dockerfile.job --iidfile "$iid_file" .
image=$(<"$iid_file")
[[ $image =~ ^sha256:[a-f0-9]{64}$ ]] || fail 'Docker 没有返回有效的隔离作业镜像 ID。'
[[ $(docker image inspect --format '{{.Id}}' "$image") == "$image" ]] || fail '隔离作业镜像无法读取。'
export APP_GENERATION_JOB_IMAGE="$image"

log=$(mktemp "$data/service-XXXXXXXX.log")
if [[ ${endpoints[2]} == 1 && -n $legacy_key ]]; then
  DEEPSEEK_API_KEY="$legacy_key" node scripts/start-local.mjs >"$log" 2>&1 &
else
  node scripts/start-local.mjs >"$log" 2>&1 &
fi
launcher_pid=$!
unset legacy_key

if ! ready_urls=$(node --input-type=module - "$launcher_pid" "$log" <<'NODE'
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { previewListenPort, previewOrigin, webListenPort, webOrigin } from './server/config.mjs';

const [, , pid, log] = process.argv;

function probe(port, host, method, path) {
  return new Promise((resolve) => {
    const req = request({
      hostname: '127.0.0.1', port, method, path, headers: { Host: host, Origin: webOrigin.origin },
    }, (response) => {
      response.resume();
      resolve({ status: response.statusCode, headers: response.headers });
    });
    req.once('error', () => resolve({}));
    req.setTimeout(750, () => req.destroy());
    req.end();
  });
}

const deadline = Date.now() + 30_000;
while (Date.now() < deadline) {
  try {
    process.kill(Number(pid), 0);
  } catch {
    break;
  }
  const [web, iframe, output] = await Promise.all([
    probe(webListenPort, webOrigin.host, 'GET', '/'),
    probe(previewListenPort, previewOrigin.host, 'HEAD', '/p/invalid/index.html'),
    readFile(log, 'utf8'),
  ]);
  if (web.status === 200 && /^text\/html\b/i.test(web.headers['content-type'] ?? '') &&
      iframe.status === 404 && iframe.headers['access-control-allow-origin'] === webOrigin.origin &&
      output.split(/\r?\n/).includes('App generation worker ready')) {
    console.log(`工作台 ${webOrigin.origin}/\n预览 ${previewOrigin.origin}/`);
    process.exit(0);
  }
  await wait(250);
}
process.exit(1);
NODE
);
then
  fail "工作台、预览或生成服务未就绪。请查看 $log。"
fi

printf '%s\n隔离镜像 %s\n数据 %s\n日志 %s\n按 Ctrl+C 停止。\n' "$ready_urls" "$image" "$data" "$log"
if wait "$launcher_pid"; then
  fail "服务已退出。请查看 $log。"
else
  code=$?
  printf '服务已退出（%s）。请查看 %s。\n' "$code" "$log" >&2
  exit "$code"
fi
