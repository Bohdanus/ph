"""Tests for claude_transcripts.py. Run: python3 -I -m unittest discover -s .skills/claude-code-chat-history -p 'test_*.py'"""
import contextlib
import io
import json
import os
import shutil
import tempfile
import unittest

import claude_transcripts as ct

SID = '11111111-2222-4333-8444-555555555555'
OTHER = '66666666-7777-4888-8999-aaaaaaaaaaaa'
AGENT = 'abc123def4567890'
PROJ = '-Users-someone-ph'


def rec(**kw):
    return json.dumps(kw, ensure_ascii=False)


def user_text(text, ts='2026-12-13T19:00:00.000Z'):
    return rec(type='user', timestamp=ts, message={'role': 'user', 'content': text})


def write_lines(path, lines):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w', encoding='utf-8') as fh:
        fh.write('\n'.join(lines) + '\n')


class Fixture(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix='ct-test-')
        self.proj = os.path.join(self.root, PROJ)
        self.main = os.path.join(self.proj, SID + '.jsonl')
        self.other = os.path.join(self.proj, OTHER + '.jsonl')
        self.sub = os.path.join(self.proj, SID, 'subagents', 'agent-%s.jsonl' % AGENT)
        lines = [
            user_text('Please review PEWORK-355 with opus advisors, email me at dev@example.com'),
            rec(type='assistant', timestamp='2026-12-13T19:01:00.000Z', message={
                'role': 'assistant', 'content': [
                    {'type': 'text', 'text': 'Launching the advisor. token: sk-abcdefghijklmnopqrstuvwx'},
                    {'type': 'tool_use', 'id': 'toolu_1', 'name': 'Agent', 'input': {
                        'model': 'opus', 'subagent_type': 'general-purpose',
                        'description': 'Opus advisor: parallel review machinery', 'prompt': 'advise'}}]}),
            # The same launch repeated, as the log does for parallel batches.
            rec(type='assistant', timestamp='2026-12-13T19:01:01.000Z', message={
                'role': 'assistant', 'content': [
                    {'type': 'tool_use', 'id': 'toolu_1', 'name': 'Agent', 'input': {
                        'model': 'opus', 'subagent_type': 'general-purpose',
                        'description': 'Opus advisor: parallel review machinery', 'prompt': 'advise'}}]}),
            rec(type='user', timestamp='2026-12-13T19:01:02.000Z', message={
                'role': 'user', 'content': [{'type': 'tool_result', 'tool_use_id': 'toolu_1', 'content': [
                    {'type': 'text', 'text': 'Async agent launched. agentId: %s (internal)' % AGENT}]}]}),
            rec(type='user', timestamp='2026-12-13T19:27:00.000Z', message={
                'role': 'user', 'content': 'Another Claude session sent a message:\n<agent-message from="%s">'
                                           'DECISION MEMO: keep the journal.</agent-message>' % AGENT}),
        ]
        write_lines(self.main, lines)
        write_lines(self.other, [user_text('Unrelated chat about fonts')])
        write_lines(self.sub, [
            rec(type='assistant', timestamp='2026-12-13T19:26:00.000Z', message={
                'role': 'assistant', 'content': [{'type': 'tool_use', 'id': 'toolu_h', 'name': 'SubagentHandback',
                                                  'input': {'message': 'DECISION MEMO full text, section 6'}}]})])

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def run_cli(self, *argv):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            code = ct.main(['--root', self.root] + list(argv))
        return code, out.getvalue()


class SessionsAndGrep(Fixture):
    def test_sessions_lists_main_and_subagent_with_first_prompt(self):
        code, out = self.run_cli('sessions', '--days', '0')
        self.assertEqual(code, 0)
        self.assertIn(SID, out)
        self.assertIn('main', out)
        self.assertIn('subagent', out)
        self.assertIn('Please review PEWORK-355', out)

    def test_grep_reports_record_index_and_redacts_secrets_and_emails(self):
        code, out = self.run_cli('grep', 'PEWORK-355', '--days', '0', '--file', self.main)
        self.assertEqual(code, 0)
        self.assertIn('#0 2026-12-13 19:00:00 user/text', out)
        self.assertNotIn('dev@example.com', out)
        _code, out = self.run_cli('grep', 'Launching', '--days', '0', '--file', self.main)
        self.assertIn('<key-redacted>', out)
        self.assertNotIn('sk-abcdefghijklmnopqrstuvwx', out)

    def test_grep_is_case_insensitive_and_respects_max(self):
        _code, out = self.run_cli('grep', 'opus', '--days', '0', '--file', self.main, '--max', '1')
        self.assertEqual(len([l for l in out.splitlines() if l.strip()]), 1)


class Agents(Fixture):
    def test_launch_is_listed_once_with_model_and_handback_record(self):
        _code, out = self.run_cli('agents', self.main)
        lines = [l for l in out.splitlines() if l.strip()]
        self.assertEqual(len(lines), 1, out)
        self.assertIn('model=opus', lines[0])
        self.assertIn('agent=%s' % AGENT, lines[0])
        self.assertIn('handback=#4', lines[0])

    def test_launch_without_result_reports_no_agent(self):
        path = os.path.join(self.proj, 'lonely.jsonl')
        write_lines(path, [rec(type='assistant', message={'role': 'assistant', 'content': [
            {'type': 'tool_use', 'id': 'x', 'name': 'Task', 'input': {'model': 'sonnet', 'description': 'd'}}]})])
        _code, out = self.run_cli('agents', path)
        self.assertIn('agent=-', out)
        self.assertIn('handback=none', out)


class Handback(Fixture):
    def test_prefers_subagent_transcript_and_accepts_prefix(self):
        code, out = self.run_cli('handback', self.main, AGENT[:6])
        self.assertEqual(code, 0)
        self.assertIn('from subagent transcript', out)
        self.assertIn('DECISION MEMO full text, section 6', out)

    def test_falls_back_to_parent_agent_message(self):
        os.remove(self.sub)
        code, out = self.run_cli('handback', self.main, AGENT)
        self.assertEqual(code, 0)
        self.assertIn('from agent-message in parent', out)
        self.assertIn('DECISION MEMO: keep the journal.', out)

    def test_unknown_agent_exits_nonzero(self):
        code, _out = self.run_cli('handback', self.main, 'ffffffff')
        self.assertEqual(code, 1)


class Dump(Fixture):
    def test_dump_prints_requested_range_only(self):
        _code, out = self.run_cli('dump', self.main, '1', '1')
        self.assertIn('#1 ', out)
        self.assertNotIn('#0 ', out)
        self.assertNotIn('#2 ', out)


class Redaction(unittest.TestCase):
    def test_home_paths_keys_and_jwts_are_masked(self):
        text = 'at /Users/alice/x password=hunter2hunter2 Bearer abcdefghijkl eyJabcdefghij.klmnopqrstuv.wxyzwxyzwxyz'
        out = ct.redact(text)
        self.assertNotIn('alice', out)
        self.assertNotIn('hunter2hunter2', out)
        self.assertNotIn('abcdefghijkl', out)
        self.assertNotIn('eyJabcdefghij', out)

    def test_prose_is_not_over_redacted(self):
        text = 'the token budget is fine and the advice stays readable'
        self.assertEqual(ct.redact(text), text)


class ReviewRegressions(Fixture):
    def test_dangling_symlink_named_jsonl_is_skipped(self):
        os.symlink(os.path.join(self.root, 'missing-target'), os.path.join(self.proj, 'dangling.jsonl'))
        code, out = self.run_cli('sessions', '--days', '0')
        self.assertEqual(code, 0)
        self.assertNotIn('dangling', out)

    def test_handback_fallback_accepts_a_prefix_of_the_agent_id(self):
        os.remove(self.sub)
        code, out = self.run_cli('handback', self.main, AGENT[:6])
        self.assertEqual(code, 0)
        self.assertIn('DECISION MEMO: keep the journal.', out)

    def test_handback_rejects_a_subagent_transcript_as_input(self):
        code, _out = self.run_cli('handback', self.sub, AGENT)
        self.assertEqual(code, 2)

    def test_dump_rejects_an_inverted_range(self):
        code, out = self.run_cli('dump', self.main, '5', '1')
        self.assertEqual(code, 2)
        self.assertEqual(out, '')

    def test_missing_transcript_file_is_an_error_not_a_traceback(self):
        code, _out = self.run_cli('agents', os.path.join(self.root, 'nope.jsonl'))
        self.assertEqual(code, 2)

    def test_non_string_timestamp_does_not_crash(self):
        self.assertEqual(ct.stamp({'timestamp': 1705312245.1}), '')

    def test_invalid_regex_is_an_error_not_a_traceback(self):
        code, _out = self.run_cli('grep', '[unclosed', '--days', '0', '--file', self.main)
        self.assertEqual(code, 2)

    def test_negative_dump_start_is_rejected(self):
        code, _out = self.run_cli('dump', self.main, '-1', '1')
        self.assertEqual(code, 2)

    def test_launch_without_tool_id_is_not_dropped(self):
        path = os.path.join(self.proj, 'noid.jsonl')
        block = {'type': 'tool_use', 'name': 'Agent', 'input': {'model': 'opus', 'description': 'first'}}
        block2 = {'type': 'tool_use', 'name': 'Agent', 'input': {'model': 'opus', 'description': 'second'}}
        write_lines(path, [rec(type='assistant', message={'role': 'assistant', 'content': [block]}),
                           rec(type='assistant', message={'role': 'assistant', 'content': [block2]})])
        _code, out = self.run_cli('agents', path)
        self.assertIn('desc=first', out)
        self.assertIn('desc=second', out)

    def test_non_jsonl_path_is_rejected(self):
        path = os.path.join(self.proj, 'plain.json')
        write_lines(path, [user_text('x')])
        code, _out = self.run_cli('agents', path)
        self.assertEqual(code, 2)

    def test_prompt_starting_with_angle_bracket_is_kept(self):
        path = os.path.join(self.proj, 'html.jsonl')
        write_lines(path, [user_text('<html>hello</html> please fix')])
        self.assertEqual(ct.first_prompt(path), '<html>hello</html> please fix')


class ReadOnly(Fixture):
    def test_commands_never_change_transcripts(self):
        before = {p: (os.path.getsize(p), os.path.getmtime(p)) for p in (self.main, self.other, self.sub)}
        self.run_cli('sessions', '--days', '0')
        self.run_cli('grep', 'PEWORK', '--days', '0')
        self.run_cli('agents', self.main)
        self.run_cli('handback', self.main, AGENT)
        after = {p: (os.path.getsize(p), os.path.getmtime(p)) for p in before}
        self.assertEqual(before, after)
        self.assertEqual(sorted(os.listdir(self.root)), [PROJ])


if __name__ == '__main__':
    unittest.main()
