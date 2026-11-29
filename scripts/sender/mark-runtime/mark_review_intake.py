"""Read current MARK reviews, verify contextual approvals, and queue one host task.
No invented Slack message or approval: reaction evidence remains on its real post.
"""
import json,time,hashlib,sqlite3
from contextlib import closing
from pathlib import Path
from datetime import datetime,timezone
from slack_review_approval import approval_for,seal,read,unseal
from slack_pipeline_delivery import merge_state


def poll(state_path,client,binding,inbox_path=None):
    state=json.loads(Path(state_path).read_text(encoding='utf-8-sig'));accepted=[]
    for item in state.get('items',[]):
        root=item.get('slack_thread_ts')
        if not root or item.get('admin_delivery_hold') or item.get('status') in ('deleted','cancelled'):continue
        pending=[k for k in ('article','newsletter') if item.get('slack_'+k+'_review_path') and item.get(k+'_approval_status')!='approved' and (item.get('status')=='review' if k=='article' else not item.get('sender_campaign_id'))]
        if not pending:continue
        messages=client.conversations_replies(channel=binding['channel_id'],ts=root,limit=100)['messages']
        post=next((m for m in messages if m['ts']==root),{})
        candidates=[]
        if any(r.get('name')=='white_check_mark' and set(r.get('users',[])) & set(binding['human_ids']) for r in post.get('reactions',[])):candidates.append((root,True))
        candidates.extend((m['ts'],False) for m in messages[1:] if m.get('user') in binding['human_ids'])
        history=client.conversations_history(channel=binding['channel_id'],oldest=root,inclusive=False,limit=100)['messages']
        candidates.extend((m['ts'],False) for m in history if m.get('user') in binding['human_ids'] and ('approved' in m.get('text','').lower() or 'approve ' in m.get('text','').lower()))
        fields={};evidence=[]
        for kind in pending:
            review=Path(item['slack_'+kind+'_review_path'])
            for ts,reaction in candidates:
                try: receipt=approval_for(review,ts,reaction=reaction)
                except ValueError:continue
                out=review.with_name(review.name.replace('.review.json','.approval.json'))
                out.write_text(json.dumps(seal(receipt),indent=2)+'\n',encoding='utf-8')
                fields.update({kind+'_approval_status':'approved',kind+'_approved_at':receipt['approved_at'],'slack_'+kind+'_approval_receipt':str(out),'slack_'+kind+'_approval_message_ts':ts})
                evidence.append({'kind':kind,'receipt':str(out),'source_ts':ts,'evidence':'white_check_mark' if reaction else 'human_text'})
                break
        if not fields:continue
        if inbox_path:
            identity=hashlib.sha256(json.dumps(evidence,sort_keys=True).encode()).hexdigest()
            # The host event is explicitly distinguished from human Slack messages.
            payload={'type':'host_verified_review_approval','mark_review_approval':evidence,'text':'HOST VERIFIED APPROVAL for '+item['slug']+'. Use the attached signed evidence. Schedule the approved newsletter once through the corrected publisher after its preflight checks; preserve the article publication date. No new approval is needed.','channel':binding['channel_id'],'thread_ts':root}
            with closing(sqlite3.connect(inbox_path)) as con, con:
                ts=str(int(time.time()))+'.'+str(int(identity[:8],16)%1000000).zfill(6)
                # Review-specific marker makes retries and restarts idempotent.
                marker='mark-approval:'+identity
                if not con.execute('SELECT 1 FROM messages WHERE agent=? AND sender=?',('website_newsletter',marker)).fetchone():
                    con.execute('INSERT INTO messages(agent,ts,root,sender,payload,created,state) VALUES(?,?,?,?,?,?,?)',('website_newsletter',ts,root,marker,json.dumps(payload),time.time(),'queued'))
        merge_state(Path(state_path),item['slug'],fields);accepted.append(item['slug'])
    return accepted
