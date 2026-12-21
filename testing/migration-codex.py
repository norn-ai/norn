#!/usr/bin/python3
"""A local foreground writer with Codex's metadata, hook and turn formats."""
import datetime
import json
import os
import socket
import sys
import time
import uuid
from pathlib import Path

home = Path.home()
session = str(uuid.uuid4())
folder = home / '.codex/sessions/2026/01/01'
folder.mkdir(parents=True, exist_ok=True)
file = (folder / f'rollout-2026-01-01T00-00-00-{session}.jsonl').open('a', buffering=1)


def report(state=None):
    params = dict(pane_id=os.environ['HERDR_PANE_ID'], source='herdr:codex',
                  agent='codex', seq=time.time_ns(), agent_session_id=session)
    method = 'pane.report_agent'
    if state == 'reply':
        method = 'pane.report_agent_reply'
        params['text'] = 'received'
    elif state:
        params['state'] = state
    else:
        method = 'pane.report_agent_session'
        params['session_start_source'] = 'startup'
    with socket.socket(socket.AF_UNIX) as sock:
        sock.connect(str(home / 'config/herdr/herdr.sock'))
        sock.sendall((json.dumps(dict(id=str(time.time_ns()), method=method, params=params)) + '\n').encode())
        assert 'error' not in json.loads(sock.recv(8192))


def event(**payload):
    now = datetime.datetime.now(datetime.timezone.utc).isoformat().replace('+00:00', 'Z')
    print(json.dumps(dict(type='event_msg', timestamp=now, payload=payload)), file=file)


time.sleep(.4)
print(json.dumps(dict(type='session_meta', payload=dict(id=session, session_id=session, cwd=os.getcwd(),
      source='cli', thread_source='user', originator='codex-tui', cli_version='0.177.4'))), file=file)
report()
report('idle')
(home / ('mock-' + os.environ['HERDR_PANE_ID'])).write_text(str(os.getpid()))
print('ready')
for line in sys.stdin:
    text = line.strip()
    if not text:
        continue
    with (home / 'typed').open('a') as trace:
        print(text, file=trace)
    # The native integration reads Codex activity from the terminal title.
    print('\033]0;⠋ Working\007', end='', flush=True)
    time.sleep(1.5)
    turn = str(uuid.uuid4())
    event(type='task_started', turn_id=turn, started_at=int(time.time()))
    for item in [dict(type='UserMessage', id='input-'+turn, content=[dict(type='text', text=text)]),
                 dict(type='AgentMessage', id='answer-'+turn, phase='final_answer',
                      content=[dict(type='Text', text='received')])]:
        event(type='item_completed', thread_id=session, turn_id=turn,
              completed_at_ms=int(time.time()*1000), item=item)
    event(type='task_complete', turn_id=turn, last_agent_message='received')
    time.sleep(1.2)
    report('reply')
    print('\033]0;Codex\007', end='', flush=True)
    report('idle')
