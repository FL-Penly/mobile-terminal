# 复现实验

本次用 64 vCPU Xeon Platinum 8457C Linux devbox、Chrome 151.0.7922.71（/opt/google/chrome/chrome）、Node 22.23.2、playwright-core 1.61.0-alpha-1781023400000、hc 0.1.22 和 Toxiproxy 2.12.0。需要 tmux、bash、vim、openssl、Python 3、iproute2、util-linux、可用的非特权 user/mount/PID/net namespace；CLI 场景另外需要本机的 codex、claude。每次实验创建新结果目录并记录版本、实际 CPU 亲和性、二进制和前端哈希。

## 从提交构建

以下为 bash。在可访问本地实验分支的仓库运行 `git worktree add`。分别在新建的实验 worktree 构建，与日常服务的静态目录分开。启动器仅在私有网络和私有 /tmp 中直接启动二进制。

```bash
repo=$(git rev-parse --show-toplevel)
export LAB=$(mktemp -d)
git -C "$repo" worktree add --detach "$LAB/base" 466d9ea3e9b503a7fdb4aae579dbbc9d969a51a4
git -C "$repo" worktree add --detach "$LAB/candidate" perf/vpn-466d9ea
for tree in "$LAB/base" "$LAB/candidate"; do
  (cd "$tree/frontend" && nice -n 12 npm ci && nice -n 12 npm run build) || exit 1
  (cd "$tree/server" && nice -n 12 cargo build --release --locked -j2) || exit 1
done
export TOXIPROXY_BIN=$(command -v toxiproxy-server || command -v toxiproxy-server-linux-amd64)
export PLAYWRIGHT_CORE_PATH=$(node -p "require('path').dirname(require.resolve('playwright-core/package.json'))")
# 如果从全局 CLI 使用 playwright-core，以上两个变量可直接填入各自的绝对路径。
s="$LAB/candidate/scripts/vpn-perf"
run_suite() {
  local name=$1
  shift
  VPN_RESULTS="$LAB/$name" "$s/lab.sh" "$@"
}
```

本机依赖路径为 `~/.local/share/mt-weaknet/bin/toxiproxy-server-linux-amd64` 和 `~/.npm-global/lib/node_modules/@playwright/cli/node_modules/playwright-core`。二者只作为工具读取。首次安装 npm/Cargo 依赖需要正常包源，隔离实验运行时仅有 loopback。每套实验的 HOME、XDG、hc socket/session、tmux socket、监听端口、Git fixture、浏览器 profile、TLS 测试钥匙及日志互相独立。运行器优先级 nice 12，限两颗可用 CPU；可在外层 `taskset` 进一步指定核。不要使用项目根目录的启动脚本做实验。

## 配对与验证

```bash
run_suite matrix "$s/matrix.sh"
run_suite links "$s/links.sh"
run_suite tls "$s/reopen.sh"
run_suite http "$s/http.sh"
run_suite update "$s/update.sh"
run_suite wire "$s/wire.sh"
run_suite mixed "$s/mixed.sh"
run_suite throughput node "$s/throughput.cjs"
run_suite idle node "$s/idle.cjs"
run_suite screen node "$s/screen.cjs"
run_suite input node "$s/input.cjs"
run_suite predictive node "$s/echo.cjs"
run_suite agents python3 "$s/agents.py"
run_suite regression python3 "$s/regression.py"
run_suite trace "$s/trace.sh"
run_suite credit python3 "$s/credit.py"
run_suite history "$s/history.sh"
run_suite flashes-p0 "$s/flashes.sh" P0
run_suite flashes-p1 "$s/flashes.sh" P1
run_suite metadata "$s/metadata.sh"
python3 "$s/summarize.py" "$LAB" "$LAB/summary"
```

正式三档各在独立命名空间完成，等价于分别传 `matrix.sh P0`、`links.sh P0`，再对 P1/P2 重复。每个场景仍按 AB、BA、AB。对照 5,200 行的固定负载，可在 `lab.sh` 的命令位置使用 `env VPN_FIXED_ROWS=5200 node "$s/browser.cjs" 7702 P2 "$LAB/fixed/run.json" saturation 8`，其中 fixed 为传给 run_suite 的新目录名。单因素比较对应 `9ad528e` 和归档内的 `experiments/coalesce.patch`，两端前端相同，主表另以原始基线与实际交付版重新配对。命名空间 PID 1 退出时，内核回收其子进程和私有监听器。

仓库回归在候选前端目录执行 `npm test -- --maxWorkers=2` 和 `npm run build`。Rust 测试、Clippy 在实验私有环境运行；例中从已安装的工具链和依赖缓存读取，避免测试碰到宿主 /tmp 和终端服务。

```bash
run_suite rust bash -ec '
  export CARGO_HOME="$1/.cargo" RUSTUP_HOME="$1/.rustup" PATH="$1/.cargo/bin:$PATH"
  cd "$LAB/candidate/server"
  cargo test --locked --offline -j2
  cargo clippy --locked --offline -j2 -- -D warnings
' bash "$HOME"
```

## 只重算报告

```bash
report="$repo/docs/performance/2026-12-05-vpn"
# 若 repo 指向日常 master，请用实验分支 worktree 的绝对路径。
dest=$(mktemp -d)
tar -xzf "$report/raw.tar.gz" -C "$dest"
python3 "$repo/scripts/vpn-perf/summarize.py" "$dest/evidence" "$dest/summary"
diff "$report/summary.json" "$dest/summary/summary.json"
```

归档内 `matrix` 与 `links` 为正式每轮 JSON 和远端逐键/行号日志。`runs/accepted-*` 保存相应套件的原始网络、进程与版本记录；`runs` 的其他目录、`exploration` 为不同阶段的对照和失败样本。以各目录的 versions.txt 标识产物，早期探索无版本文件时以阶段记录为准。`provenance` 包含构建、起止状态与清理核验。归档仅包含实验数据；不包含浏览器 profile、私钥或二进制文件。
