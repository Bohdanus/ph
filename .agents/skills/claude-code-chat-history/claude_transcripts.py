#!/usr/bin/env python3
"""Read-only inspector for Claude Code transcripts (CLI and the Code tab of the desktop app).

Layout, verified on macOS:

  ~/.claude/projects/<encoded-cwd>/<session-id>.jsonl                  main session
  ~/.claude/projects/<encoded-cwd>/<session-id>/subagents/agent-<id>.jsonl  subagent

Records are JSON objects, one per line. Text lives in message.content (a string or a
list of blocks: text, tool_use, tool_result, thinking). Queued prompts appear as
type "queue-operation" with a top-level content string.

The script only reads. It writes nothing except to stdout. Output is redacted for common
secret shapes, e-mail addresses and home-directory names, but treat it as sensitive.

Stdlib only, Python 3.8+.
"""
import argparse
import glob
import json
import os
import re
import sys
import time
from datetime import datetime, timezone

DEFAULT_ROOT = os.environ.get('CLAUDE_PROJECTS_DIR') or os.path.join(
    os.path.expanduser('~'), '.claude', 'projects')
AGENT_TOOLS = ('Agent', 'Task')

_REDACTIONS = [
    (re.compile(r'\bsk-[A-Za-z0-9_\-]{16,}'), '<key-redacted>'),
    (re.compile(r'\bsbp_[A-Za-z0-9]{16,}'), '<key-redacted>'),
    (re.compile(r'\bgh[pousr]_[A-Za-z0-9]{20,}'), '<key-redacted>'),
    (re.compile(r'\bxox[abprs]-[A-Za-z0-9\-]{10,}'), '<key-redacted>'),
    (re.compile(r'\beyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}'), '<jwt-redacted>'),
    (re.compile(r'(?i)\b(api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|passwd)'
                r'(["\']?\s*[:=]\s*["\']?)([^\s"\',;<]{6,})'), r'\1\2<redacted>'),
    (re.compile(r'(?i)\bbearer\s+[A-Za-z0-9._\-]{8,}'), 'Bearer <redacted>'),
    (re.compile(r'[\w.+-]+@[\w-]+(?:\.[\w-]+)+'), '<email>'),
    (re.compile(r'/Users/[^/\s"\']+'), '~'),
    (re.compile(r'/home/[^/\s"\']+'), '~'),
]


def redact(text):
    for rx, repl in _REDACTIONS:
        text = rx.sub(repl, text)
    return text


def iter_records(path):
    """Yield (line_index, record) for each parseable JSON line. Blank and broken lines are skipped."""
    with open(path, 'r', encoding='utf-8', errors='replace') as fh:
        for idx, line in enumerate(fh):
            line = line.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
            except ValueError:
                continue
            if isinstance(rec, dict):
                yield idx, rec


def blocks(rec):
    """Yield (kind, role, text) for every text-bearing part of one record. Thinking is skipped."""
    msg = rec.get('message') if isinstance(rec.get('message'), dict) else None
    role = (msg.get('role') if msg else None) or rec.get('type') or '?'
    if msg is not None:
        content = msg.get('content')
        if isinstance(content, str):
            yield ('text', role, content)
        elif isinstance(content, list):
            for b in content:
                if not isinstance(b, dict):
                    continue
                kind = b.get('type')
                if kind == 'text':
                    yield ('text', role, b.get('text') or '')
                elif kind == 'tool_use':
                    yield ('tool_use', role, '%s %s' % (
                        b.get('name', ''), json.dumps(b.get('input', {}), ensure_ascii=False)))
                elif kind == 'tool_result':
                    inner = b.get('content')
                    if isinstance(inner, list):
                        inner = ' '.join(x.get('text', '') for x in inner if isinstance(x, dict))
                    yield ('tool_result', role, str(inner or ''))
    elif rec.get('type') == 'queue-operation' and isinstance(rec.get('content'), str):
        yield ('queued', 'user', rec['content'])


def stamp(rec):
    ts = rec.get('timestamp')
    if not isinstance(ts, str):
        return ''
    return ts[:19].replace('T', ' ')


def find_files(root, days=1, only=None):
    """Transcripts modified within `days` (0 = all), oldest first. `only` short-circuits the walk."""
    if only:
        return [only]
    cutoff = time.time() - days * 86400 if days else None
    found = []
    for dirpath, _dirs, files in os.walk(root):
        for name in files:
            if name.endswith('.jsonl'):
                path = os.path.join(dirpath, name)
                try:
                    mtime = os.path.getmtime(path)  # follows symlinks; a dangling one raises
                except OSError:
                    continue
                if cutoff is None or mtime >= cutoff:
                    found.append((mtime, path))
    return [path for _mtime, path in sorted(found)]


def is_subagent(path):
    return os.sep + 'subagents' + os.sep in path


def label(path):
    """Session id, plus the agent id for subagent transcripts."""
    base = os.path.basename(path)[:-len('.jsonl')]
    if is_subagent(path):
        return '%s/%s' % (os.path.basename(os.path.dirname(os.path.dirname(path))), base)
    return base


_WRAPPERS = ('<system-reminder>', '<command-', '<local-command', '<task-notification',
             '<user-prompt-submit-hook', '<agent-message')


def first_prompt(path):
    """First real user prompt. Skips harness wrappers, not every prompt that happens to start with '<'."""
    for _idx, rec in iter_records(path):
        for kind, role, text in blocks(rec):
            if role == 'user' and kind in ('text', 'queued'):
                text = text.strip()
                if text and not text.startswith(_WRAPPERS) and 'Another Claude session' not in text:
                    return text
    return ''


def snippet(text, match, context):
    start = max(0, match.start() - context)
    end = min(len(text), match.end() + context)
    return text[start:end].replace('\n', ' | ')


# ---------------------------------------------------------------- commands


def cmd_sessions(args):
    rows = []
    for path in find_files(args.root, days=args.days):
        count = 0
        for _ in iter_records(path):
            count += 1
        proj = os.path.relpath(path, args.root).split(os.sep)[0]
        kind = 'subagent' if is_subagent(path) else 'main'
        rows.append((os.path.getmtime(path), kind, count, label(path), proj, path))
    for mtime, kind, count, name, proj, path in rows:
        when = datetime.fromtimestamp(mtime, tz=timezone.utc).strftime('%m-%d %H:%M')
        prompt = redact(first_prompt(path)[:100]) if kind == 'main' else ''
        print('%s  %-8s %6d  %s  [%s]  %s' % (when, kind, count, name, proj[-36:], prompt))
    print('(%d transcripts; UTC mtimes)' % len(rows), file=sys.stderr)
    return 0


def cmd_grep(args):
    try:
        rx = re.compile(args.pattern, re.I)
    except re.error as exc:
        print('invalid pattern: %s' % exc, file=sys.stderr)
        return 2
    hits = 0
    for path in find_files(args.root, days=args.days, only=args.file):
        for idx, rec in iter_records(path):
            for kind, role, text in blocks(rec):
                match = rx.search(text)
                if not match:
                    continue
                print('%s#%d %s %s/%s: ...%s...' % (
                    label(path), idx, stamp(rec), role, kind,
                    redact(snippet(text, match, args.context))))
                hits += 1
                if hits >= args.max:
                    return 0
    return 0


def cmd_dump(args):
    if args.start < 0 or args.start > args.end:
        print('need 0 <= start <= end, got %d..%d' % (args.start, args.end), file=sys.stderr)
        return 2
    for idx, rec in iter_records(args.file):
        if idx < args.start or idx > args.end:
            continue
        for kind, role, text in blocks(rec):
            print('#%d %s %s/%s: %s' % (idx, stamp(rec), role, kind,
                                       redact(text[:args.max_chars])))
    return 0


def _launches(path):
    """Agent/Task tool calls in one transcript, deduplicated by tool-use id (the log repeats parallel launches)."""
    seen = {}
    agent_of_tool = {}
    handbacks = {}
    for idx, rec in iter_records(path):
        msg = rec.get('message') if isinstance(rec.get('message'), dict) else {}
        content = msg.get('content') if isinstance(msg.get('content'), list) else []
        for b in content:
            if not isinstance(b, dict):
                continue
            if b.get('type') == 'tool_use' and b.get('name') in AGENT_TOOLS:
                key = b.get('id') or 'line-%d-%d' % (idx, len(seen))
                if key not in seen:
                    inp = b.get('input') or {}
                    seen[key] = {
                        'idx': idx, 'ts': stamp(rec), 'model': inp.get('model'),
                        'type': inp.get('subagent_type'), 'desc': inp.get('description') or '',
                        'tool_id': b.get('id')}
            if b.get('type') == 'tool_result':
                inner = b.get('content')
                if isinstance(inner, list):
                    inner = ' '.join(x.get('text', '') for x in inner if isinstance(x, dict))
                m = re.search(r'agentId: ([0-9a-f]{8,})', str(inner or ''))
                if m:
                    agent_of_tool[b.get('tool_use_id')] = m.group(1)
        raw = json.dumps(rec, ensure_ascii=False)
        for agent in set(re.findall(r'agent-message from=\\?"([0-9a-f]{8,})', raw)) | set(
                re.findall(r'<task-id>([0-9a-f]{8,})</task-id>', raw)):
            handbacks.setdefault(agent, idx)
    out = []
    for tool_id, info in sorted(seen.items(), key=lambda kv: kv[1]['idx']):
        agent = agent_of_tool.get(tool_id)
        info['agent'] = agent
        info['handback_idx'] = handbacks.get(agent) if agent else None
        out.append(info)
    return out


def cmd_agents(args):
    for info in _launches(args.file):
        print('#%d %s model=%s type=%s agent=%s handback=%s desc=%s' % (
            info['idx'], info['ts'], info['model'], info['type'], info['agent'] or '-',
            ('#%d' % info['handback_idx']) if info['handback_idx'] is not None else 'none',
            redact(info['desc'])))
    return 0


def _subagent_file(parent, agent):
    pattern = os.path.join(parent[:-len('.jsonl')], 'subagents', 'agent-%s*.jsonl' % agent)
    matches = glob.glob(pattern)
    return matches[0] if matches else None


def cmd_handback(args):
    parent = args.file
    if is_subagent(parent):
        print('pass the parent transcript, not a subagent transcript', file=sys.stderr)
        return 2
    sub = _subagent_file(parent, args.agent)
    if sub:
        last = None
        for _idx, rec in iter_records(sub):
            msg = rec.get('message') if isinstance(rec.get('message'), dict) else {}
            for b in msg.get('content') or []:
                if isinstance(b, dict) and b.get('type') == 'tool_use' and b.get('name') == 'SubagentHandback':
                    last = (b.get('input') or {}).get('message')
        if last:
            print('[from subagent transcript %s]' % os.path.basename(sub))
            print(redact(last[:args.max_chars]))
            return 0
    for idx, rec in iter_records(parent):
        for kind, role, text in blocks(rec):
            m = re.search(r'from="%s[0-9a-f]*">(.*?)</agent-message>' % re.escape(args.agent), text, re.S)
            if m:
                print('[from agent-message in parent, record #%d]' % idx)
                print(redact(m.group(1)[:args.max_chars]))
                return 0
    print('no handback found for agent %s' % args.agent, file=sys.stderr)
    return 1


def build_parser():
    ap = argparse.ArgumentParser(description='Read-only Claude Code transcript inspector.')
    ap.add_argument('--root', default=DEFAULT_ROOT, help='projects root (default: %(default)s)')
    sub = ap.add_subparsers(dest='cmd')
    sub.required = True

    s = sub.add_parser('sessions', help='list transcripts modified in the last N days')
    s.add_argument('--days', type=int, default=1, help='0 means all (default: 1)')
    s.set_defaults(fn=cmd_sessions)

    g = sub.add_parser('grep', help='regex search over message text, tool inputs and tool results')
    g.add_argument('pattern')
    g.add_argument('--file', help='search one transcript instead of the recent ones')
    g.add_argument('--days', type=int, default=1, help='0 means all (default: 1)')
    g.add_argument('--context', type=int, default=100)
    g.add_argument('--max', type=int, default=50)
    g.set_defaults(fn=cmd_grep)

    d = sub.add_parser('dump', help='print records START..END of one transcript')
    d.add_argument('file')
    d.add_argument('start', type=int)
    d.add_argument('end', type=int)
    d.add_argument('--max-chars', type=int, default=800)
    d.set_defaults(fn=cmd_dump)

    a = sub.add_parser('agents', help='list Agent/Task launches with their handback status')
    a.add_argument('file')
    a.set_defaults(fn=cmd_agents)

    h = sub.add_parser('handback', help="print a subagent's final report")
    h.add_argument('file', help='the parent transcript')
    h.add_argument('agent', help='agent id, or a prefix of it')
    h.add_argument('--max-chars', type=int, default=4000)
    h.set_defaults(fn=cmd_handback)
    return ap


def main(argv=None):
    args = build_parser().parse_args(argv)
    file_arg = getattr(args, 'file', None)
    if file_arg is not None and (not file_arg.endswith('.jsonl') or not os.path.isfile(file_arg)):
        print('transcript must be an existing .jsonl file: %s' % file_arg, file=sys.stderr)
        return 2
    if file_arg is None and not os.path.isdir(args.root):
        print('projects root not found: %s' % args.root, file=sys.stderr)
        return 2
    try:
        return args.fn(args)
    except BrokenPipeError:
        return 0
    except OSError as exc:
        print('cannot read transcript: %s' % exc, file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
