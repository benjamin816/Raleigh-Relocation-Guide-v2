import unittest,tempfile,urllib.error,json
from contextlib import closing
from pathlib import Path
from unittest.mock import patch
from email.message import Message
from sender_campaign_monitor import SenderApi,SenderRateLimit
from local_slack_worker import resolve_codex_executable
class MarkRepairTests(unittest.TestCase):
 def test_cooldown_is_durable_across_clients(self):
  with tempfile.TemporaryDirectory() as d:
   credential=Path(d)/'sender-token.clixml';headers=Message();headers['Retry-After']='90'
   error=urllib.error.HTTPError('https://api.sender.net/v2/campaigns',429,'limited',headers,None)
   first=SenderApi(credential);first._token='test-only'
   with patch('sender_campaign_monitor.urllib.request.urlopen',side_effect=error) as request:
    with self.assertRaises(SenderRateLimit):first.get('/campaigns')
    next_client=SenderApi(credential);next_client._token='test-only'
    with self.assertRaises(SenderRateLimit):next_client.get('/campaigns')
    self.assertEqual(request.call_count,1)
   self.assertGreater(first.backoff_until(),0)
 def test_packaged_codex_recovery(self):
  result=resolve_codex_executable(r'C:/Users/benja/AppData/Local/OpenAI/Codex/bin/0ab0e7a8f3779036/codex.exe')
  self.assertTrue(Path(result).is_file())
 def test_other_weekday_rejected(self):
  from sender_newsletter_publisher import approve
  from types import SimpleNamespace
  import hashlib
  with tempfile.TemporaryDirectory() as d:
   f=Path(d)/'email.html';f.write_text('{$unsubscribe_link}')
   a=SimpleNamespace(html=str(f),sha256=hashlib.sha256(f.read_bytes()).hexdigest(),schedule='2026-12-03 10:00:00',receipt='not-used')
   with self.assertRaisesRegex(ValueError,'Monday'):approve(a)
if __name__=='__main__':unittest.main()

class MarkApprovalPollTests(unittest.TestCase):
 def test_reaction_without_mention_records_both_once(self):
  import sqlite3,json
  import mark_review_intake as m
  from unittest.mock import Mock
  with tempfile.TemporaryDirectory() as d:
   root=Path(d);state=root/'pipeline.json';db=root/'inbox.db'
   item={'slug':'current','status':'review','slack_thread_ts':'100','slack_article_review_path':str(root/'a.review.json'),'slack_newsletter_review_path':str(root/'n.review.json')}
   state.write_text(json.dumps({'items':[item]}),encoding='utf-8')
   with closing(sqlite3.connect(db)) as c, c:c.execute('create table messages(agent text,ts text,root text,sender text,payload text,created text,state text)')
   client=Mock();client.conversations_replies.return_value={'messages':[{'ts':'100','reactions':[{'name':'white_check_mark','users':['BEN']}]}]};client.conversations_history.return_value={'messages':[]}
   with patch.object(m,'approval_for',return_value={'approved_at':'2026-11-29T20:00:00Z'}),patch.object(m,'seal',side_effect=lambda x:x):
    self.assertEqual(m.poll(state,client,{'channel_id':'C','human_ids':['BEN']},db),['current'])
    self.assertEqual(m.poll(state,client,{'channel_id':'C','human_ids':['BEN']},db),[])
   with closing(sqlite3.connect(db)) as c, c:
    rows=c.execute('select payload from messages').fetchall();self.assertEqual(len(rows),1);self.assertEqual(json.loads(rows[0][0])['type'],'host_verified_review_approval')
   saved=json.loads(state.read_text());self.assertEqual(saved['items'][0]['newsletter_approval_status'],'approved');self.assertEqual(saved['items'][0]['article_approval_status'],'approved')
 def test_held_review_never_polled(self):
  import mark_review_intake as m
  from unittest.mock import Mock
  with tempfile.TemporaryDirectory() as d:
   p=Path(d)/'state.json';p.write_text(json.dumps({'items':[{'slug':'held','slack_thread_ts':'100','admin_delivery_hold':'owner hold'}]}))
   client=Mock();self.assertEqual(m.poll(p,client,{'channel_id':'C','human_ids':['BEN']}),[]);client.conversations_replies.assert_not_called()
