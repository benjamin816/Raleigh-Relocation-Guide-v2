"""Signed-Slack-only Living newsletter publisher. Draft-first, resumable, no sends."""
import argparse,hashlib,json,os,time,re,urllib.request,urllib.error
from pathlib import Path
from datetime import datetime,timezone
from zoneinfo import ZoneInfo
from email.utils import parsedate_to_datetime
from sender_campaign_monitor import SenderApi,SenderRateLimit,_atomic_json,_load_token
from slack_review_approval import verify_receipt

GROUP='dJ2y5D';EASTERN=ZoneInfo('America/New_York')
def credential_path():
    candidates=[Path(os.environ.get('LOCALAPPDATA',''))/'RaleighGuide/sender-token.clixml',Path.home()/'AppData/Local/Packages/OpenAI.Codex_2p2nqsd0c76g0/LocalCache/Local/RaleighGuide/sender-token.clixml']
    return next(p for p in candidates if p.is_file())

class PublisherApi(SenderApi):
    def request(self,method,path,body=None):
        if self.backoff_until()>time.time():raise SenderRateLimit('Sender cooldown active; no request made')
        # Space this publisher's requests below the account's shared minute limit.
        time.sleep(1.5)
        req=urllib.request.Request('https://api.sender.net/v2'+path,data=json.dumps(body).encode() if body is not None else None,headers={'Authorization':'Bearer '+_load_token(self.credential_path),'Accept':'application/json','Content-Type':'application/json'},method=method)
        try:
            with urllib.request.urlopen(req,timeout=40) as r:return json.load(r)
        except urllib.error.HTTPError as e:
            if e.code==429:
                value=e.headers.get('Retry-After','120')
                try:until=time.time()+max(1,float(value))
                except ValueError:
                    try:until=parsedate_to_datetime(value).timestamp()
                    except (ValueError,TypeError,OverflowError):until=time.time()+120
                _atomic_json(self.backoff_path,{'until':max(self.backoff_until(),until),'reason':'HTTP_429'})
                raise SenderRateLimit('Sender cooldown saved; resume this same campaign later') from e
            raise
    def get(self,path):return self.request('GET',path)

def data(r):return r.get('data',r)
def groups(c):
    return [str(x.get('id')) if isinstance(x,dict) else str(x) for x in c.get('campaign_groups',c.get('groups',[]))]

def verify_provider_content(campaign, approved_html):
    content=campaign.get('html',{})
    if isinstance(content,dict):content=content.get('html_content','')
    if not isinstance(content,str):raise ValueError('Sender content readback missing')
    # Sender converts its legacy unsubscribe token and appends its mandatory free-plan branding.
    # Only that known footer suffix is excluded; all approved body copy must match exactly.
    content=content.replace('{{ unsubscribe_link }}','{$unsubscribe_link}')
    prefix=re.split(r'<table\s+id="sender-branding"',content,maxsplit=1)[0]
    def body(value):return re.sub(r'[\r\n]+', '\n', re.sub(r'</body>\s*</html>\s*$', '',value,flags=re.I)).strip()
    if body(prefix)!=body(approved_html):raise ValueError('Sender body differs from the approved artifact')


def approve(args):
    raw=Path(args.html).read_bytes();digest=hashlib.sha256(raw).hexdigest()
    if digest.lower()!=args.sha256.lower():raise ValueError('HTML changed after approval')
    html=raw.decode('utf-8-sig')
    if '{$unsubscribe_link}' not in html:raise ValueError('Sender unsubscribe tag missing')
    slot=datetime.strptime(args.schedule,'%Y-%m-%d %H:%M:%S').replace(tzinfo=EASTERN)
    if slot.weekday()!=0 or (slot.hour,slot.minute,slot.second)!=(20,0,0):raise ValueError('Use Monday at 8 p.m. Eastern')
    if slot<=datetime.now(EASTERN):raise ValueError('Reviewed slot has passed; never silently move it')
    receipt=verify_receipt(args.receipt,'newsletter',args.html,digest,args.schedule)
    return html,digest,slot,receipt

def _publish(args,api=None):
    html,digest,slot,receipt=approve(args)
    if args.validate_only:return {'valid':True,'sha256':digest,'schedule_eastern':args.schedule,'group_id':GROUP}
    proof=json.loads(Path(args.preflight).read_text(encoding='utf-8'))
    if (not getattr(args,'prepare_only',False) and proof.get('timezone')!='America/New_York') or proof.get('from_email')!='hello@raleighncguide.com' or not proof.get('domain_authenticated') or proof.get('group_id')!=GROUP or not proof.get('living_membership_verified') or not proof.get('no_historical_duplicate'):
        raise ValueError('Account/domain/Living audience/duplicate preflight incomplete')
    if (datetime.now(timezone.utc)-datetime.fromisoformat(proof['checked_at'])).total_seconds()>86400:raise ValueError('Refresh preflight verification before scheduling')
    cred=credential_path();api=api or PublisherApi(cred);ledger_path=cred.parent/'sender-campaign-state.json'
    ledger=json.loads(ledger_path.read_text(encoding='utf-8-sig')) if ledger_path.exists() else {};key=slot.date().isoformat();entry=ledger.get(key)
    if entry and entry.get('html_sha256')!=digest:raise ValueError('A different issue occupies this slot')
    campaigns=[];page=1
    while True:
        result=api.get('/campaigns?limit=100&page='+str(page));rows=result.get('data',[]);campaigns.extend(rows if isinstance(rows,list) else [rows]);meta=result.get('meta',{})
        if page>=int(meta.get('last_page') or 1):break
        page+=1
    for c in campaigns:
        if c.get('schedule_time')==args.schedule and c.get('status') in ('SCHEDULED','SENDING','SENT'):
            if not entry or c['id']!=entry.get('campaign_id'):raise ValueError('Sender already has a campaign in the reviewed slot')
    title='Living in Raleigh | '+key+' | '+args.subject
    matches=[c for c in campaigns if c.get('title')==title or c.get('subject')==args.subject]
    if not entry and matches:raise ValueError('An existing matching campaign must be reconciled; no duplicate created')
    if not entry:
        ledger[key]={'status':'creation_pending','html_sha256':digest,'schedule_eastern':args.schedule,'approval_slack_receipt':args.receipt,'title':title};_atomic_json(ledger_path,ledger)
        created=data(api.request('POST','/campaigns',{'title':title,'subject':args.subject,'from':'The Living in Raleigh Team','reply_to':'hello@raleighncguide.com','content_type':'html','content':html,'groups':[GROUP],'preheader':args.preheader}))
        if not created.get('id'):raise ValueError('Creation response ambiguous; inspect existing draft before retry')
        entry=ledger[key];entry.update(campaign_id=created['id'],status='draft_created');_atomic_json(ledger_path,ledger)
    cid=entry.get('campaign_id')
    if not cid:raise ValueError('Creation outcome unresolved; reconcile existing draft rather than creating another')
    current=data(api.get('/campaigns/'+cid))
    verify_provider_content(current,html)
    if groups(current)!=[GROUP] or current.get('reply_to')!='hello@raleighncguide.com':raise ValueError('Campaign audience or sender does not match the approved route')
    if getattr(args,'prepare_only',False):
        return {'campaign_id':cid,'status':current.get('status'),'schedule_eastern':None,'group_id':GROUP,'campaign_url':'https://app.sender.net/campaigns/'+cid}
    if current.get('status')=='SCHEDULED':
        if current.get('schedule_time')!=args.schedule:raise ValueError('Existing campaign has a different slot')
    else:
        errors=api.get('/campaigns/'+cid+'/errors')
        if errors.get('errors'):raise ValueError('Sender campaign preflight reports errors')
        if any('SPF' in w.get('title','') or 'DKIM' in w.get('title','') for w in errors.get('warnings',[])):raise ValueError('Sender domain authentication warning')
        for attempt in range(2):
            try:api.request('POST','/campaigns/'+cid+'/schedule',{'schedule_time':args.schedule})
            except SenderRateLimit:raise
            except Exception:
                current=data(api.get('/campaigns/'+cid))
                if current.get('status')=='SCHEDULED' and current.get('schedule_time')==args.schedule:break
                if attempt:raise
                continue
            current=data(api.get('/campaigns/'+cid))
            if current.get('status')=='SCHEDULED' and current.get('schedule_time')==args.schedule:break
            if attempt:raise ValueError('Scheduling not confirmed after same-draft retry')
    entry['status']='scheduled';_atomic_json(ledger_path,ledger)
    return {'campaign_id':cid,'status':'SCHEDULED','schedule_eastern':args.schedule,'group_id':GROUP,'campaign_url':'https://app.sender.net/campaigns/'+cid}

def publish(args,api=None):
    if args.validate_only:return _publish(args,api)
    import msvcrt
    lock_path=credential_path().parent/'sender-newsletter-publisher.lock'
    with lock_path.open('a+b') as lock:
        lock.seek(0)
        if not lock.read(1):lock.write(b'0');lock.flush()
        lock.seek(0)
        try:msvcrt.locking(lock.fileno(),msvcrt.LK_NBLCK,1)
        except OSError:raise ValueError('Another publisher is active; no duplicate request made')
        try:return _publish(args,api)
        finally:lock.seek(0);msvcrt.locking(lock.fileno(),msvcrt.LK_UNLCK,1)

def main():
    p=argparse.ArgumentParser();p.add_argument('--html',required=True);p.add_argument('--subject',required=True);p.add_argument('--receipt',required=True);p.add_argument('--sha256',required=True);p.add_argument('--schedule',required=True);p.add_argument('--preheader',default='');p.add_argument('--preflight',default='');p.add_argument('--validate-only',action='store_true');p.add_argument('--prepare-only',action='store_true');args=p.parse_args();print(json.dumps(publish(args)))
if __name__=='__main__':main()
