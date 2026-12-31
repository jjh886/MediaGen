#!/bin/bash
# 只预置本机 socket。账号首次登录时由 systemd 按需创建独立进程和私有目录。
set -euo pipefail
cd -- "$(dirname -- "$0")"
slots=${1:-99}
[[ $EUID == 0 && $slots =~ ^[1-9][0-9]?$ ]] || { echo '请用 root 执行 install-pool.sh [实例上限 1-99]' >&2; exit 2; }
python3 - "$slots" <<'PY'
from pathlib import Path
import re,sys,json
legacy=Path('/etc/mediagen-doubao.env')
env=dict(l.split('=',1) for l in legacy.read_text().splitlines() if '=' in l and not l.startswith('#'))
assert re.fullmatch(r'[0-9a-f]{64}',env['DOUBAO_ACCOUNT_HASH'])
config=Path('/etc/mediagen-doubao-pool.json')
if config.exists():
    old=json.loads(config.read_text())
    if old['slots']>int(sys.argv[1]) or old['legacy']!=env['DOUBAO_ACCOUNT_HASH']:
        sys.exit('拒绝缩减已有实例或覆盖原账号，请先检查现有绑定')
out=Path('/etc/mediagen-doubao-pool.env')
out.write_text(''.join(k+'='+env[k]+'\n' for k in ('PATH','LD_LIBRARY_PATH','LANG') if k in env))
out.chmod(0o600)
PY
install -m 0644 mediagen-doubao@.service mediagen-doubao@.socket /etc/systemd/system/
# CLI 首次运行才解包搜索工具。仅沿用原服务已批准的只读工具，不开放数据目录的执行权限。
python3 - <<'PY'
from pathlib import Path
import re,subprocess
units=Path('/etc/systemd/system')
mounts=subprocess.check_output(['systemctl','show','mediagen-doubao.service','-p','BindReadOnlyPaths','--value'],text=True)
for mount in mounts.split():
    match=re.fullmatch(r'(/opt/[\w.-]+/rg):/var/lib/private/[\w.-]+/(\.local/share/doubao_cli/sandbox_envs_dir/sandbox_runtime/bases/[0-9a-f]+/bin/rg)(?::rbind)?',mount)
    if not match: continue
    source,relative=match.groups()
    tool=Path(source)
    if tool.resolve()!=tool or tool.stat().st_uid!=0 or tool.stat().st_mode & 0o022:
        raise SystemExit('原服务的搜索工具必须由 root 管理')
    dest='/var/lib/private/mg-doubao-%i/'+relative
    unit='mediagen-doubao@%i.service'
    header=f'[Unit]\nBindsTo={unit}\nAfter={unit}\nPartOf={unit}\n'
    (units/'mediagen-doubao-search@.path').write_text(header+f'\n[Path]\nPathExists={dest}\n')
    (units/'mediagen-doubao-search@.service').write_text(header+f'''
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/bin/systemctl --read-only bind {unit} {source} {dest}
''')
    drop=units/'mediagen-doubao@.service.d'
    drop.mkdir(exist_ok=True)
    (drop/'search.conf').write_text('[Unit]\nWants=mediagen-doubao-search@%i.path\n')
    break
PY
systemctl daemon-reload
units=()
for ((i=1;i<=slots;i++)); do units+=("mediagen-doubao@$i.socket"); done
systemctl enable --now "${units[@]}"
# 不修改原服务、登录文件或全局并发。所有 socket 就绪后再启用多账号入口。
python3 - "$slots" <<'PY'
from pathlib import Path
import json,sys
env=dict(l.split('=',1) for l in Path('/etc/mediagen-doubao.env').read_text().splitlines() if '=' in l)
p=Path('/etc/mediagen-doubao-pool.json')
tmp=p.with_suffix('.tmp')
tmp.write_text(json.dumps(dict(slots=int(sys.argv[1]),legacy=env['DOUBAO_ACCOUNT_HASH'],auto=True)))
import shutil
shutil.chown(tmp, group='mediagen')
tmp.chmod(0o640)
tmp.replace(p)
PY
