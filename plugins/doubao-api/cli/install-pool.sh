#!/bin/bash
# 在已安装官方 CLI 的服务器上执行。参数为新增独立实例总数，不包括原单账号实例。
set -euo pipefail
cd -- "$(dirname -- "$0")"
slots=${1:-}
[[ $EUID == 0 && $slots =~ ^[1-9][0-9]?$ ]] || { echo '请用 root 执行 install-pool.sh <实例数 1-99>' >&2; exit 2; }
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
systemctl daemon-reload
for ((i=1;i<=slots;i++)); do
  systemctl enable --now "mediagen-doubao@$i.socket"
done
# 不修改原服务、登录文件或全局并发。所有 socket 就绪后再启用多账号入口。
python3 - "$slots" <<'PY'
from pathlib import Path
import json,sys
env=dict(l.split('=',1) for l in Path('/etc/mediagen-doubao.env').read_text().splitlines() if '=' in l)
p=Path('/etc/mediagen-doubao-pool.json')
tmp=p.with_suffix('.tmp')
tmp.write_text(json.dumps(dict(slots=int(sys.argv[1]),legacy=env['DOUBAO_ACCOUNT_HASH'])))
tmp.chmod(0o644)
tmp.replace(p)
PY
