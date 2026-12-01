"""Actual worker recovery, process I/O shutdown and exclusive ownership in Docker."""
import json
import os
from pathlib import Path
import queue
import re
import signal
import subprocess
import sys
import tempfile

from worker_lifecycle_fixture import worker_services

if not Path('/.dockerenv').exists():
    sys.exit(77)


workers = []
children = []
with tempfile.TemporaryDirectory() as directory, worker_services() as (peers, config):
    root = Path(directory)
    # The assertions below inspect JSON bytes and persisted process IDs.
    config['persistence'] = {'backend': 'json'}
    path = root / 'config.yaml'

    def start(session='same', ready=True):
        config['persistence']['directory'] = str(root / 'sessions' / session)
        path.write_text(json.dumps(config))
        log = (root / f'worker-{len(workers)}.log').open('w+')
        process = subprocess.Popen([sys.argv[1], '--config', str(path), '--session', session],
                                   stdout=log, stderr=log)
        workers.append((process, log))
        if not ready:
            return process, log
        try:
            peer = peers.get(timeout=8)
            peer.wait('ready')
        except (queue.Empty, EOFError, OSError) as error:
            output = Path(log.name).read_text(errors='replace')
            raise RuntimeError(f'worker did not become ready (exit={process.poll()}): {output}') from error
        return process, peer

    def failed(process, log):
        assert process.wait(timeout=5) != 0
        log.seek(0)
        return log.read()

    def shutdown(process, peer):
        peer.stop()
        assert process.wait(timeout=3) == 0

    try:
        # Keep quick-command sessions for the cross-worker stale-ID checks.
        first, peer = start()
        result = peer.run('spawn_process', {'executable': '/bin/sh', 'arguments': ['-c', 'printf FIRST'], 'expected_runtime_milliseconds': 1000, 'auto_release': False})
        old = re.search(r'proc_[0-9a-f-]+_\d+', result).group()
        snapshot = root / 'sessions/same/state/state.json'
        original = snapshot.read_bytes()
        duplicate, log = start(ready=False)
        assert 'exclusive session ownership' in failed(duplicate, log)
        assert snapshot.read_bytes() == original
        independent, other = start('different')
        shutdown(independent, other)
        shutdown(first, peer)

        second, peer = start()
        result = peer.run('spawn_process', {'executable': '/bin/sh', 'arguments': ['-c', 'printf SECOND'], 'expected_runtime_milliseconds': 1000, 'auto_release': False})
        new = re.search(r'proc_[0-9a-f-]+_\d+', result).group()
        assert old != new
        stale = peer.run('read_process', {'session_id': old, 'full': True})
        assert 'SECOND' not in stale and ('not found' in stale or 'unknown' in stale or 'not_found' in stale or 'no such' in stale.lower() or 'no live process session' in stale), stale
        current = peer.run('read_process', {'session_id': new, 'full': True})
        assert 'SECOND' in current, current
        assert old in snapshot.read_text() and new in snapshot.read_text()
        pidfile = root / 'descendant.pid'
        peer.run('run_command', {'command': f'sleep 30 & echo $! > {pidfile}',
                                'expected_runtime_milliseconds': 1000})
        child = int(pidfile.read_text())
        children.append(child)
        shutdown(second, peer) # Must exit before the inherited pipe reaches EOF.
        os.kill(child, 0)

        # Retained terminal IDs, like pipe IDs above, cannot alias a session
        # created by the restarted worker even when its persistent state returns.
        terminal_owner, peer = start('terminal-recovery')
        arguments = {'executable': '/bin/sh', 'arguments': ['-c', 'printf TTY-FIRST'],
                     'tty': True, 'expected_runtime_milliseconds': 1000, 'auto_release': False}
        result = peer.run('spawn_process', arguments)
        old_terminal = re.search(r'proc_[0-9a-f-]+_\d+', result).group()
        shutdown(terminal_owner, peer)
        terminal_owner, peer = start('terminal-recovery')
        arguments['arguments'] = ['-c', 'printf TTY-SECOND']
        result = peer.run('spawn_process', arguments)
        new_terminal = re.search(r'proc_[0-9a-f-]+_\d+', result).group()
        assert old_terminal != new_terminal
        stale = peer.run('read_process', {'session_id': old_terminal})
        assert 'no live process session' in stale and 'TTY-SECOND' not in stale, stale
        current = peer.run('read_process', {'session_id': new_terminal, 'full': True})
        assert 'TTY-SECOND' in current, current
        shutdown(terminal_owner, peer)

        # A live terminal child belongs to worker shutdown even though it is
        # independent of agent-run cancellation. Observe its PID disappearing.
        terminal_owner, peer = start('terminal-owner')
        result = peer.run('spawn_process', {'executable': '/bin/sleep',
            'arguments': ['30'], 'tty': True, 'expected_runtime_milliseconds': 0})
        terminal_pid = int(re.search(r'\[\[pid\]\]: (\d+)', result).group(1))
        children.append(terminal_pid)
        os.kill(terminal_pid, 0)
        shutdown(terminal_owner, peer)
        try:
            os.kill(terminal_pid, 0)
            raise AssertionError('terminal child survived worker shutdown')
        except ProcessLookupError:
            children.remove(terminal_pid)

        # Crash with an executed child still alive: CLOEXEC must prevent that
        # child from retaining ownership of the parent's session lock.
        owner, peer = start()
        peer.run('run_command', {'command': f'sleep 30 & echo $! > {pidfile}',
                                'expected_runtime_milliseconds': 1000})
        children.append(int(pidfile.read_text()))
        owner.kill()
        owner.wait(timeout=3)
        successor, peer = start()
        shutdown(successor, peer)

        # Startup failure releases the lock before a repaired session retries.
        bad = root / 'sessions/broken/state'
        bad.mkdir(parents=True)
        (bad / 'state.json').write_text('invalid json')
        broken, log = start('broken', ready=False)
        failed(broken, log)
        (bad / 'state.json').unlink()
        repaired, peer = start('broken')
        shutdown(repaired, peer)
        print('worker ownership, TTY recovery non-aliasing, terminal shutdown and pipe lifetime: passed')
    finally:
        for process, log in workers:
            if process.poll() is None:
                process.kill()
                process.wait()
            log.close()
        for child in children:
            try:
                os.kill(child, signal.SIGKILL)
            except ProcessLookupError:
                pass
