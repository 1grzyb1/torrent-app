#!/usr/bin/env python3
"""Runs Claude Code for agent jobs from the torrent search in Jellyfin (home PC, user service torrent-agent).

Long-polls torrent-app (127.0.0.1:8098, AGENT_TOKEN from deploy/pc/.env) for work. Each task is one phase of a
job (search / download / subtitles); the runner starts `claude -p` in this project with the "pobieranie" skill,
a per-job MCP server `ui` (torrent-app /mcp/<job>, the agent's channel to the UI) and only these tools:
pobierz.py, sleep, the skill and the `ui` tools. Claude's text and tool calls go to the job log in the UI.

  ./deploy/pc/agent-runner.py            # normally run by systemd: deploy/pc/torrent-agent.service
Environment: TORRENT_APP_URL (default http://127.0.0.1:8098), CLAUDE_BIN, AGENT_MAX_PARALLEL (2),
AGENT_PHASE_TIMEOUT (900 s), AGENT_MODEL (overrides the model torrent-app asks for).
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
PROJECT = os.path.dirname(os.path.dirname(HERE))
APP = os.environ.get('TORRENT_APP_URL', 'http://127.0.0.1:8098').rstrip('/')
MAX_PARALLEL = int(os.environ.get('AGENT_MAX_PARALLEL', '2'))
PHASE_TIMEOUT = int(os.environ.get('AGENT_PHASE_TIMEOUT', '900'))
CACHE = os.path.expanduser('~/.cache/pobierz')
# What the agent may do without asking (it runs headless, everything else is denied by dontAsk).
ALLOWED_TOOLS = [
    'Bash(./deploy/pc/pobierz.py:*)',
    'Bash(deploy/pc/pobierz.py:*)',
    'Bash(sleep:*)',
    'Skill',
    'mcp__ui',
]


def read_env():
    values = {}
    try:
        with open(os.path.join(HERE, '.env'), encoding='utf-8') as f:
            for line in f:
                if '=' in line and not line.startswith('#'):
                    key, value = line.rstrip('\n').split('=', 1)
                    values[key] = value
    except FileNotFoundError:
        pass
    return values


TOKEN = os.environ.get('AGENT_TOKEN') or read_env().get('AGENT_TOKEN')
CLAUDE = os.environ.get('CLAUDE_BIN') or shutil.which('claude') or os.path.expanduser('~/.local/bin/claude')


def log(*args):
    print(time.strftime('%H:%M:%S'), *args, flush=True)


def call(path, payload=None, timeout=30):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(APP + path, data=data, method='POST' if data is not None else 'GET',
                                 headers={'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=timeout) as res:
        body = res.read()
        return json.loads(body) if res.status == 200 and body else None


def describe(block):
    """One log line for a tool call."""
    name, args = block.get('name', '?'), block.get('input') or {}
    if name == 'Bash':
        return '$ ' + str(args.get('command', ''))[:300]
    if name.startswith('mcp__ui__') or name == 'ToolSearch':
        return None  # torrent-app logs its own tools
    if name == 'Skill':
        return 'skill ' + str(args.get('skill') or args.get('command') or '')
    return name


class Run:
    def __init__(self, task):
        self.task = task
        self.job = task['jobId']
        self.lines = []
        self.lock = threading.Lock()
        self.proc = None
        self.cancelled = False

    def push(self, line):
        if line:
            with self.lock:
                self.lines.append(line)

    def flush(self):
        with self.lock:
            lines, self.lines = self.lines, []
        try:
            answer = call(f'/api/agent/runner/jobs/{self.job}/log', {'lines': lines})
        except (urllib.error.URLError, OSError) as e:
            log(self.job, 'log failed:', e)
            with self.lock:
                self.lines[:0] = lines
            return
        if answer and answer.get('cancel') and self.proc and self.proc.poll() is None:
            log(self.job, 'cancelled in the UI, stopping claude')
            self.cancelled = True
            self.proc.terminate()

    def heartbeat(self):
        while self.proc and self.proc.poll() is None:
            time.sleep(3)
            self.flush()

    def claude(self, resume):
        task = self.task
        mcp = {'mcpServers': {'ui': {'type': 'http', 'url': f'{APP}/mcp/{self.job}',
                                     'headers': {'Authorization': 'Bearer ' + task['mcpToken']}}}}
        fd, mcp_file = tempfile.mkstemp(prefix='torrent-agent-', suffix='.json')
        with os.fdopen(fd, 'w') as f:
            json.dump(mcp, f)
        cmd = [CLAUDE, '-p', '--output-format', 'stream-json', '--verbose',
               '--mcp-config', mcp_file, '--strict-mcp-config',
               '--permission-mode', 'dontAsk', '--allowedTools', ','.join(ALLOWED_TOOLS)]
        model = os.environ.get('AGENT_MODEL') or task.get('model')
        if model:
            cmd += ['--model', model]
        if resume:
            cmd += ['--resume', resume]
        os.makedirs(CACHE, exist_ok=True)
        env = {**os.environ, 'POBIERZ_CACHE': os.path.join(CACHE, f'zadanie-{self.job}.json')}
        session, result, ok = None, None, False
        stderr = tempfile.TemporaryFile(mode='w+')
        try:
            self.proc = subprocess.Popen(cmd, cwd=PROJECT, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                         stderr=stderr, text=True, bufsize=1)
            self.proc.stdin.write(task['prompt'])
            self.proc.stdin.close()
            killer = threading.Timer(PHASE_TIMEOUT, self.proc.kill)
            killer.start()
            threading.Thread(target=self.heartbeat, daemon=True).start()
            for raw in self.proc.stdout:
                try:
                    msg = json.loads(raw)
                except ValueError:
                    continue
                session = msg.get('session_id') or session
                if msg.get('type') == 'assistant':
                    for block in msg.get('message', {}).get('content', []):
                        if block.get('type') == 'text':
                            self.push(block['text'].strip()[:500])
                        elif block.get('type') == 'tool_use':
                            self.push(describe(block))
                elif msg.get('type') == 'result':
                    result = msg.get('result') or ''
                    ok = not msg.get('is_error')
            self.proc.wait()
            killer.cancel()
            stderr.seek(0)
            err = stderr.read().strip()
            if self.proc.returncode != 0 and not result:
                result = None
                if err:
                    log(self.job, 'claude stderr:', err[-500:])
            return session, ok and self.proc.returncode == 0, result, err
        finally:
            stderr.close()
            os.unlink(mcp_file)

    def run(self):
        task = self.task
        log(self.job, 'phase', task['phase'], '(resume)' if task.get('resume') else '')
        error = None
        try:
            session, ok, result, err = self.claude(task.get('resume'))
            if not ok and task.get('resume') and result is None and not self.cancelled:
                # the conversation is gone (e.g. another PC user / cleared history): the prompt stands on its own
                log(self.job, 'resume failed, starting a new conversation')
                session, ok, result, err = self.claude(None)
            if not ok and not self.cancelled:
                detail = (result or err or '').strip()
                if re.search(r'authenticat|oauth|/login|not logged in|api key', detail, re.I):
                    error = ('Claude na PC nie jest zalogowany. Na PC uruchom `claude` w terminalu, zaloguj się (/login) '
                             'i spróbuj ponownie. (' + detail[-160:] + ')')
                else:
                    error = 'Claude zakończył się błędem: ' + (detail[-300:] or 'brak szczegółów')
        except Exception as e:  # noqa: BLE001 - report anything to the UI
            session, ok, result, error = None, False, None, f'agent-runner: {e}'
        self.flush()
        try:
            call(f'/api/agent/runner/jobs/{self.job}/finished',
                 {'sessionId': session, 'ok': ok, 'result': result, 'error': error})
        except (urllib.error.URLError, OSError) as e:
            log(self.job, 'cannot report the end:', e)
        log(self.job, 'phase', task['phase'], 'finished', 'ok' if ok else error)


def main():
    if not TOKEN:
        sys.exit('brak AGENT_TOKEN (deploy/pc/.env albo zmienna środowiskowa)')
    if not os.path.exists(CLAUDE):
        sys.exit(f'nie ma claude ({CLAUDE}); ustaw CLAUDE_BIN')
    log(f'agent-runner: {APP}, claude {CLAUDE}, project {PROJECT}, up to {MAX_PARALLEL} at once')
    slots = threading.Semaphore(MAX_PARALLEL)
    while True:
        slots.acquire()
        try:
            task = call('/api/agent/runner/next?wait=25', timeout=40)
        except (urllib.error.URLError, OSError) as e:
            slots.release()
            log('torrent-app unreachable:', e)
            time.sleep(10)
            continue
        if not task:
            slots.release()
            continue

        def work(t=task):
            try:
                Run(t).run()
            finally:
                slots.release()

        threading.Thread(target=work, daemon=True).start()


if __name__ == '__main__':
    main()
