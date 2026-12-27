#!/usr/bin/python3
import os,subprocess,pathlib,json,urllib.parse,urllib.request,time,pwd,signal
base=pathlib.Path('/var/lib/loyalpro-replica-drill');app=base/'app';pg='/var/lib/postgresql/18/replica-drill'
subprocess.run(['ip','link','set','lo','up'],check=True)
# Prove there is no external route in this network namespace.
assert not subprocess.check_output(['ip','route','show','default']).strip()
offset=(base/'drill.log').stat().st_size if (base/'drill.log').exists() else 0
log=open(base/'drill.log','ab');os.chmod(base/'drill.log',0o600)
ctl=['sudo','-u','postgres','/usr/lib/postgresql/18/bin/pg_ctl','-D',pg]
child=None
try:
 subprocess.run(ctl+['-l',pg+'/startup.log','-w','start'],stdout=log,stderr=log,check=True)
 recovery=subprocess.check_output(['sudo','-u','postgres','psql','-h',pg,'-p','55433','-XAt','-c','SELECT pg_is_in_recovery()'],text=True).strip()
 if recovery=='t':subprocess.run(ctl+['-w','promote'],stdout=log,stderr=log,check=True)
 env=os.environ.copy();env.update(json.loads((app/'runtime.json').read_text()))
 u=urllib.parse.urlsplit(env['DATABASE_URL']);host=u.netloc.rsplit('@',1)[0]+'@127.0.0.1:55433'
 env['DATABASE_URL']=urllib.parse.urlunsplit((u.scheme,host,u.path,u.query,u.fragment))
 env.update({'BOT_DB_HOST':'127.0.0.1','BOT_DB_PORT':'55433','DB_SSL':'false','PORT':'3301','BIND_HOST':'127.0.0.1','HOME':str(app),'TZ':'Europe/Moscow'})
 user=pwd.getpwnam('loyalpro')
 def drop():os.setgroups([]);os.setgid(user.pw_gid);os.setuid(user.pw_uid)
 child=subprocess.Popen(['/usr/local/bin/node','server.js'],cwd=app/'backend',env=env,stdout=log,stderr=log,preexec_fn=drop,start_new_session=True)
 def status(path):
  try:
   with urllib.request.urlopen('http://127.0.0.1:3301'+path,timeout=2) as r:return r.status
  except urllib.error.HTTPError as e:return e.code
 for _ in range(45):
  if child.poll() is not None:raise RuntimeError('isolated backend exited')
  try:
   if status('/')==200:break
  except Exception:pass
  time.sleep(1)
 else:raise RuntimeError('isolated backend startup timeout')
 assert status('/api/clients')==401
 assert status('/uploads/gateway/test')==404
 log.flush();logs=(base/'drill.log').read_bytes()[offset:].decode(errors='replace')
 assert 'Server running on port 3301' in logs and 'Server started WITHOUT DB' not in logs
 print('ISOLATED_DRILL_OK: PostgreSQL copy writable; migrations/startup succeeded; root=200; unauthenticated API=401; private gateway path=404; external network absent')
finally:
 if child and child.poll() is None:
  os.killpg(child.pid,signal.SIGTERM)
  try:child.wait(timeout=10)
  except subprocess.TimeoutExpired:os.killpg(child.pid,signal.SIGKILL);child.wait()
 subprocess.run(ctl+['-m','fast','-w','stop'],stdout=log,stderr=log)
 log.close()
