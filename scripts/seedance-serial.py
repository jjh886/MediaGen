#!/usr/bin/env python3
"""串行测试 20 条视频。使用 MEDIAGEN_API_KEY 和可选的 MEDIAGEN_BASE_URL（不含 /v1）。
python3 scripts/seedance-serial.py 输出目录
重复指定同一目录时只接续已记录的任务，不重发失败或受理状态不明的请求。
"""
import argparse
import fcntl
import json
import os
import re
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

PROMPTS = (
    '海浪轻轻拍打沙滩', '清晨的云雾飘过山谷', '一只橘猫在窗边伸懒腰', '风吹过金色麦田',
    '小船缓缓驶过湖面', '雨滴落在荷叶上', '白马在草原上奔跑', '夕阳下的风车慢慢转动',
    '雪花落在松树上', '一只白鹭飞过芦苇荡', '溪水流过鹅卵石', '热气球从山坡上升起',
    '海鸥掠过蓝色海面', '蝴蝶在花丛中飞舞', '阳光穿过摇曳的竹林', '小狗在草地上追球',
    '瀑布从山崖落下', '水母在深海里漂浮', '帆船驶向落日', '星空下的篝火轻轻跳动',
)
OPTIONS = dict(model='seedance-2-6', seconds='30', size='1080x1920',
               resolution='1080p', auto_retry=False)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    parser.add_argument('--key-file', type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    root = args.directory
    root.mkdir(exist_ok=True, parents=True)
    lock = (root/'run.lock').open('a')
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    base = os.environ.get('MEDIAGEN_BASE_URL', 'http://127.0.0.1:18080').rstrip('/')
    url = urlsplit(base)
    if url.scheme != 'https' and not (url.scheme == 'http' and url.hostname in ('localhost','127.0.0.1','::1')):
        raise SystemExit('远程调用请使用 HTTPS')
    key = (args.key_file.read_text() if args.key_file else os.environ.get('MEDIAGEN_API_KEY', '')).strip()
    if not key or not key.isascii() or any(c.isspace() for c in key):
        raise SystemExit('缺少有效的 MediaGen API Key')
    http = build_opener(ProxyHandler({}), NoRedirect())
    path = root/'results.json'
    plan = {'base':base,'options':OPTIONS,'prompts':list(PROMPTS)}
    state = json.loads(path.read_text()) if path.exists() else dict(plan=plan, jobs=[],queue_waits=0)
    if state['plan'] != plan:
        raise SystemExit('已有任务参数不同，请核对输出目录')
    jobs = state['jobs']

    def save():
        counts = {s:sum(j['status']==s for j in jobs) for s in ('completed','failed','cancelled')}
        counts['finished'] = sum(counts.values())
        state['counts'] = counts
        state['updated'] = int(time.time())
        tmp = root/'results.tmp'
        with tmp.open('w') as f:
            json.dump(state, f, ensure_ascii=False, indent=2)
            f.flush()
            os.fsync(f.fileno())
        tmp.replace(path)

    def call(suffix='', body=None):
        req = Request(base+'/v1/videos'+suffix, headers={
            'Authorization':'Bearer '+key, 'Content-Type':'application/json'
        }, data=json.dumps(body, ensure_ascii=False).encode() if body else None)
        try:
            with http.open(req, timeout=90) as resp:
                return resp.status,json.load(resp)
        except HTTPError as err:
            try:
                payload=json.loads(err.read(32768))
            except ValueError:
                payload={}
            return err.code,payload

    def category(data):
        e = data.get('error') or {}
        msg = str(e.get('message','')) if isinstance(e,dict) else ''
        for pattern,label in [('频控|限频|频率限制','rate_limit'),('额度已耗尽|insufficient_quota|额度不足','quota'),
                              ('未扣视频生成额度|work_video_uncharged','upstream_uncharged'),
                              ('verification_required|人工验证','verification'),('confirmation|确认视频','confirmation'),
                              ('SUBMISSION_UNKNOWN','unknown'),('work_media_incomplete','incomplete')]:
            if re.search(pattern,msg):
                return label
        code=e.get('code','') if isinstance(e,dict) else ''
        return code if re.fullmatch('[a-z_]{1,60}',str(code)) else 'other'

    save()
    for i,prompt in enumerate(PROMPTS):
        if i == len(jobs):
            jobs.append(dict(n=i+1,prompt=prompt,status='waiting'))
            save()
        job=jobs[i]
        if job['status'] in ('completed','failed','cancelled'):
            continue
        if job['status']=='submitting' and not job.get('id'):
            raise SystemExit('提交状态未知，停止并保留现场，不重复投递')
        while not job.get('id'):
            job.update(status='submitting',sent=int(time.time()))
            save()
            try:
                code,data=call(body=dict(OPTIONS,prompt=prompt))
            except (URLError, OSError, ValueError):
                raise SystemExit('提交回执未知，请核对记录，不自动重发')
            err=category(data)
            if (code,err) in ((429,'queue_full'),(409,'account_unavailable')):
                job.update(status='waiting',reason=err)
                state['queue_waits']+=1
                save()
                time.sleep(30 if code==429 else 90)
                continue
            if code in (400,401,403,404,422):
                job.update(status='rejected',reason=err)
                save()
                raise SystemExit(f'请求未被接受 HTTP {code} {err}')
            if not 200<=code<300 or not re.fullmatch('video_[a-zA-Z0-9_-]+',data.get('id','')):
                raise SystemExit(f'提交状态未知 HTTP {code}，未重发')
            job.pop('reason',None)
            job.update(id=data['id'],status='submitted')
            save()
            print(i+1,job['id'],'submitted',flush=True)
        while True:
            try:
                code,data=call('/'+job['id'])
            except (URLError,OSError,ValueError):
                time.sleep(18)
                continue
            if code in (401,403):
                raise SystemExit('令牌无效，保留已受理的任务')
            if code!=200 or data.get('id')!=job['id']:
                time.sleep(30)
                continue
            status=data.get('status')
            if status not in ('queued','in_progress','completed','failed','cancelled'):
                time.sleep(15)
                continue
            if job['status']!=status:
                job['status']=status
                if status in ('completed','failed','cancelled'):
                    job['finished']=int(time.time())
                    if status!='completed':
                        job['reason']=category(data)
                save()
                print(i+1,status,job.get('reason',''),flush=True)
            if 'finished' in job:
                break
            time.sleep(15)
    print(state['counts'],flush=True)


if __name__=='__main__':
    main()
