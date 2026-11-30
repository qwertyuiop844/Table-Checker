#!/usr/bin/env bash
# runs5.sh —— 起本地服务 + 无头 Edge，跑 e2e，跑完收摊
#
# 用法：bash runs5.sh [e2e 脚本名]   （默认 e2e_s5.js）
#
# 只管理自己拉起来的进程：退出时按 PID 关掉 python 和无头 Edge。
# 不要用 taskkill /IM msedge.exe —— 那会把用户自己开着的浏览器一起杀掉。
#
# 浏览器 profile 放在 out/profile_<时间戳>，每轮一个新的：
# 无头实例偶尔会因为上次没退干净留下锁文件而起不来，换新目录最省事，
# 也不会碰到用户真实的 Edge 配置。

set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="${1:-e2e_s5.js}"
PORT=9251
HTTP=8765
LOG="$HERE/out/s5_run.log"

mkdir -p "$HERE/out"
: > "$LOG"

PROFILE="$HERE/out/profile_$(date +%H%M%S)"

python -m http.server "$HTTP" --bind 127.0.0.1 --directory "$HERE" >/dev/null 2>&1 &
SRV=$!

"/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe" \
  --headless=new \
  --remote-debugging-port="$PORT" \
  --user-data-dir="$(cygpath -w "$PROFILE")" \
  --no-first-run --no-default-browser-check --disable-gpu \
  about:blank >"$HERE/out/edge.log" 2>&1 &
BR=$!

code=""
for _ in $(seq 1 60); do
  code=$(curl -s --noproxy '*' -o /dev/null -w "%{http_code}" "http://127.0.0.1:$PORT/json/version" || true)
  [ "$code" = "200" ] && break
  sleep 0.5
done
echo "cdp=$code  profile=$(basename "$PROFILE")" | tee -a "$LOG"

cd "$HERE"
env -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy -u ALL_PROXY -u all_proxy \
  NO_PROXY='*' node "$SCRIPT" "$PORT" 2>&1 | tee -a "$LOG"
RC=${PIPESTATUS[0]}

kill "$BR" 2>/dev/null
kill "$SRV" 2>/dev/null
echo "exit=$RC"
exit "$RC"
