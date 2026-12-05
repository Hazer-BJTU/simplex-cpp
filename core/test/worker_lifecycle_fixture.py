"""Loopback model, worker event stream and tool confirmation for lifecycle tests."""
import base64
from contextlib import contextmanager
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import queue
import re
import socketserver
import struct
import subprocess
import sys
import tempfile
import threading


def worker_test_environment():
    return {key: value for key, value in os.environ.items()
            if not (key.startswith('SIMPLEX_') and key.endswith('_SCHEMA_DIR'))}


def manage_request(launcher, request, expected_error=None, *, cwd, env=None):
    payload = base64.b64encode(json.dumps(request).encode('utf-8')).decode('ascii')
    result = subprocess.run([launcher, 'manage', '--request', payload], cwd=cwd, env=env,
                            capture_output=True, encoding='utf-8', timeout=15)
    assert result.returncode == (1 if expected_error else 0), (result.stdout, result.stderr)
    reply = json.loads(result.stdout)
    assert reply['request_id'] == request['request_id'], reply
    if expected_error:
        assert not reply['ok'] and reply['error']['code'] == expected_error, reply
    else:
        assert reply['ok'], reply
        return reply['result']


@contextmanager
def running_worker(launcher, config_path, session, cwd, peers, env):
    with tempfile.TemporaryFile() as log:
        process = subprocess.Popen(
            [launcher, "run", "--session", session, "--config", config_path],
            cwd=cwd, env=env, stdout=log, stderr=subprocess.STDOUT,
        )
        try:
            peer = peers.get(timeout=15)
            ready = peer.wait("ready")
            assert ready["session_id"] == session and ready["worker_id"], ready
            yield peer, ready["worker_id"]
            peer.stop()
            assert process.wait(timeout=10) == 0, process.returncode
        except BaseException:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=10)
            log.seek(0)
            print(log.read().decode("utf-8", errors="replace"), file=sys.stderr)
            raise


def exact(sock, size):
    data = b''
    while len(data) < size:
        part = sock.recv(size - len(data))
        if not part:
            raise EOFError()
        data += part
    return data


def receive(sock):
    head = exact(sock, 2)
    size = head[1] & 127
    if size == 126:
        size = struct.unpack('!H', exact(sock, 2))[0]
    elif size == 127:
        size = struct.unpack('!Q', exact(sock, 8))[0]
    mask = exact(sock, 4) if head[1] & 128 else None
    data = exact(sock, size)
    if mask:
        data = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
    return head[0] & 15, data


def send(sock, data, opcode=1):
    data = json.dumps(data).encode() if opcode == 1 else data
    size = len(data)
    header = bytes([128 | opcode])
    if size < 126:
        header += bytes([size])
    elif size < 65536:
        header += bytes([126]) + struct.pack('!H', size)
    else:
        header += bytes([127]) + struct.pack('!Q', size)
    sock.sendall(header + data)


class Peer:
    def __init__(self, sock):
        self.sock = sock
        self.events = queue.Queue()

    def wait(self, name):
        while True:
            value = self.events.get(timeout=8)
            if isinstance(value, Exception):
                raise value
            if value.get('event') == name:
                return value

    def run(self, name, arguments):
        # `modality` is required on every input part: the worker never infers a
        # media category from the encoding (docs/core/worker-protocol.md).
        request_id = os.urandom(8).hex()
        send(self.sock, {'type': 'payload', 'data': {
            'request_id': request_id, 'operation': 'message',
            'content': [{'type': 'text', 'modality': 'text',
                         'raw': json.dumps({'name': name, 'arguments': arguments})}]}})
        results = self.wait('tool_results')
        done = self.wait('run_finished')
        assert results['request_id'] == done['request_id'] == request_id, (results, done)
        assert done['data']['status'] == 'completed' and done['data']['durable'], done
        item, = results['data']
        returned = item['invoke_return']
        assert returned['query']['name'] == name, returned
        return returned['output']['raw']

    def stop(self):
        send(self.sock, {'type': 'signal', 'data': {'operation': 'shutdown'}})


class WorkerConnection(socketserver.BaseRequestHandler):
    def handle(self):
        sock = self.request
        peer = None
        try:
            header = b''
            while not header.endswith(b'\r\n\r\n'):
                header += exact(sock, 1)
            key = re.search(br'Sec-WebSocket-Key: ([^\r]+)', header, re.I).group(1)
            accept = base64.b64encode(hashlib.sha1(
                key + b'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest())
            sock.sendall(b'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n'
                         b'Connection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + b'\r\n\r\n')
            if b'/confirm ' in header.split(b'\r\n')[0]:
                _, raw = receive(sock)
                data = json.loads(raw)['data']
                assert data['worker_id']
                data['decision'] = 'approved'
                send(sock, {'type': 'confirmation_response', 'data': data})
            else:
                peer = Peer(sock)
                self.server.peers.put(peer)
            while True:
                opcode, data = receive(sock)
                if opcode == 8:
                    send(sock, data, 8)
                    return
                if opcode == 9:
                    send(sock, data, 10)
                elif opcode == 1 and peer:
                    peer.events.put(json.loads(data))
        except (EOFError, OSError) as error:
            if peer:
                peer.events.put(error)


class Provider(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        if self.server.observe_request is not None:
            self.server.observe_request(request)
        last = request['messages'][-1]
        if last['role'] == 'user' and isinstance(last['content'], list) and any(
                part.get('type') == 'image_url' for part in last['content']):
            delta, finish = {'role': 'assistant', 'content': 'fixture image received'}, 'stop'
        elif last['role'] == 'tool':
            delta, finish = {'role': 'assistant', 'content': 'done'}, 'stop'
        else:
            content = next(m['content'] for m in reversed(request['messages']) if m['role'] == 'user')
            if isinstance(content, list):
                content = ''.join(c.get('text', '') for c in content)
            call = json.loads(content)
            delta = {'role': 'assistant', 'tool_calls': [{
                'index': 0, 'id': os.urandom(8).hex(), 'type': 'function',
                'function': {'name': call['name'], 'arguments': json.dumps(call['arguments'])}}]}
            finish = 'tool_calls'
        frames = [{'id': 'fixture', 'choices': [{'index': 0, 'delta': delta, 'finish_reason': None}]},
                  {'id': 'fixture', 'choices': [{'index': 0, 'delta': {}, 'finish_reason': finish}]}]
        body = (''.join('data: ' + json.dumps(f) + '\n\n' for f in frames) + 'data: [DONE]\n\n').encode()
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)


@contextmanager
def worker_services(observe_request=None):
    with socketserver.ThreadingTCPServer(('127.0.0.1', 0), WorkerConnection) as router, \
            ThreadingHTTPServer(('127.0.0.1', 0), Provider) as provider:
        router.daemon_threads = True
        router.peers = queue.Queue()
        provider.observe_request = observe_request
        port = router.server_address[1]
        config = {
            'providers': {'fixture': {'plugin': 'deepseek', 'model': 'fixture',
                'endpoint': {'base_url': f'http://127.0.0.1:{provider.server_port}', 'auth': {'scheme': 'none'}},
                'retry': {'max_attempts': 0}}},
            'driver_model': 'fixture',
            'client': {'endpoint': f'ws://127.0.0.1:{port}/events'},
            'security': {'confirmation': {'endpoint': f'ws://127.0.0.1:{port}/confirm'}},
        }
        threads = [threading.Thread(target=server.serve_forever, daemon=True)
                   for server in (router, provider)]
        for thread in threads:
            thread.start()
        try:
            yield router.peers, config
        finally:
            router.shutdown()
            provider.shutdown()
            for thread in threads:
                thread.join()
