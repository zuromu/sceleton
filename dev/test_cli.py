"""Tests for the command line tool, run against the fake SCeLE in mock_scele.py.

    python3 mock_scele.py &
    python3 -m unittest test_cli
"""

import os
import sys
import tempfile
import unittest
import urllib.request
from argparse import Namespace
from pathlib import Path
from unittest import mock

MOCK = "http://127.0.0.1:8765"
os.environ["SCELE_URL"] = MOCK
os.environ["SCELE_HOME"] = tempfile.mkdtemp(prefix="scele-cli-home-")
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "cli"))
import scele  # noqa: E402


def dev(path):
    urllib.request.urlopen(urllib.request.Request(f"{MOCK}/__dev/{path}", method="POST")).read()


def login():
    session = scele.new_session()
    sesskey, uid = scele.web_login(session, "ahmad.hoesin", "pw")
    return scele.Client({"mode": "web", "username": "ahmad.hoesin", "sesskey": sesskey,
                         "cookies": session.cookies.get_dict(), "userid": uid})


class NamesTest(unittest.TestCase):
    def test_a_long_name_keeps_its_extension(self):
        name = scele.safe_name("Lecture notes " * 7 + "final.pdf")
        self.assertLessEqual(len(name), 80)
        self.assertTrue(name.endswith(".pdf"))


class PrintingTest(unittest.TestCase):
    def test_square_brackets_from_scele_are_printed_and_not_taken_as_style(self):
        event = {"timesort": 1, "activityname": "[wajib] Kuis [/] 1", "modulename": "quiz", "course": {"shortname": "[a] DSA"}}
        post = {"subject": "[penting] arr[i]", "course": "[a] DSA", "author": "[dosen]", "time": 1, "url": "",
                "message": "<p>Print arr[i], then [/]</p>"}
        with scele.console.capture() as out:
            scele.console.print(scele.events_table([event]))
            with mock.patch.object(scele, "get_news", lambda *a, **k: [post]):
                scele.cmd_news(None, Namespace(course=None, days=7, full=True))
        for text in ("[wajib] Kuis [/] 1", "[a] DSA", "[penting] arr[i]", "[dosen]", "Print arr[i], then [/]"):
            self.assertIn(text, out.get())


class DeadlinesTest(unittest.TestCase):
    def test_all_of_them_come_when_there_are_more_than_moodle_gives_at_once(self):
        everything = [{"id": i, "timesort": i} for i in range(1, 121)]

        class Moodle:
            def call(self, fn, limitnum, aftereventid=0, **params):
                return {"events": [e for e in everything if e["id"] > aftereventid][:min(limitnum, 50)]}

        self.assertEqual(scele.get_events(Moodle(), days=60), everything)


class ConfigFileTest(unittest.TestCase):
    def test_a_new_config_file_is_never_readable_by_others(self):
        # The file holds your login token, so it must not exist with a looser mode even for a moment.
        path = scele.CONFIG_DIR / "mode-check.json"
        path.unlink(missing_ok=True)
        old_umask = os.umask(0o022)
        real_chmod = scele.os.chmod
        scele.os.chmod = lambda *a, **k: None  # what the file gets when it is created
        try:
            scele.save_json(path, {"token": "t"})
        finally:
            scele.os.chmod = real_chmod
            os.umask(old_umask)
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)

    def test_an_older_config_file_is_made_private(self):
        path = scele.CONFIG_DIR / "mode-check-old.json"
        scele.CONFIG_DIR.mkdir(parents=True, exist_ok=True)
        path.write_text("{}")
        os.chmod(path, 0o644)
        scele.save_json(path, {"token": "t"})
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(scele.load_json(path, {}), {"token": "t"})


class KeychainTest(unittest.TestCase):
    def test_the_password_is_not_on_a_command_line(self):
        # Every program on the Mac can read the command lines of the others.
        calls = []

        def run(args, **kwargs):
            calls.append((args, kwargs.get("input")))
            return Namespace(returncode=0)

        with mock.patch.object(scele, "IS_MAC", True), mock.patch.object(scele.subprocess, "run", run):
            self.assertTrue(scele.keychain_set('we"ird\\user', "s3cret pw"))
        args, sent = calls[0]
        self.assertNotIn("s3cret pw", " ".join(args))
        self.assertEqual(sent, 'add-generic-password -a "we\\"ird\\\\user" -s "scele-cli" -X '
                               + "s3cret pw".encode().hex() + " -U\n")

    def test_a_password_comes_back_as_it_was_saved(self):
        # What `security` really prints for these, on macOS 27.
        for printed, password in [
            ('password: "plain pw"', "plain pw"),
            ('password: "c3bc"', "c3bc"),
            ('password: 0x67656865696DC3BC  "geheim\\303\\274"', "geheimü"),
            ('password: 0x71756F2274655C6261636B  "quo"te\\134back"', 'quo"te\\back'),
            ("security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.", None),
        ]:
            run = lambda *a, **k: Namespace(returncode=0, stdout="", stderr=printed + "\n")
            with mock.patch.object(scele, "IS_MAC", True), mock.patch.object(scele.subprocess, "run", run):
                self.assertEqual(scele.keychain_get("ahmad"), password)


class TokenTest(unittest.TestCase):
    def test_a_failed_download_does_not_print_the_token(self):
        cli = login()
        cli.mode, cli.cfg["token"] = "token", "SECRET-TOKEN"
        cli.call = lambda fn, **p: [{"name": "Week 1", "modules": [{"modname": "resource", "name": "Slides", "contents": [
            {"type": "file", "filename": "missing.pdf", "filesize": 10, "timemodified": 1,
             "fileurl": f"{MOCK}/webservice/pluginfile.php/1/mod_resource/content/0/missing.pdf"}]}]}]
        errors = scele.requests
        for error in [lambda url: errors.HTTPError(f"404 for url: {url}", response=errors.Response()),
                      lambda url: errors.ConnectionError(f"Max retries exceeded with url: {url}"),
                      lambda url: errors.ReadTimeout(f"timed out: {url}")]:
            cli.s.get = lambda url, **kw: (_ for _ in ()).throw(error(url))
            with scele.console.capture() as out:
                scele.cmd_sync(cli, Namespace(to=tempfile.mkdtemp(), course="PBP", dry_run=False))
            self.assertIn("failed", out.get())
            self.assertNotIn("SECRET-TOKEN", out.get())


class LoginTest(unittest.TestCase):
    def test_a_wrong_password_is_refused(self):
        with self.assertRaises(scele.SceleError):
            scele.web_login(scele.new_session(), "ahmad.hoesin", "wrong")


class SyncTest(unittest.TestCase):
    def setUp(self):
        self.cli = login()
        self.root = Path(tempfile.mkdtemp(prefix="scele-cli-files-"))

    def sync(self):
        with scele.console.capture() as out:
            scele.cmd_sync(self.cli, Namespace(to=str(self.root), course="PBP", dry_run=False))
        return out.get()

    def slides(self):
        return self.root / "PBP KI" / "Week 1 - Web and Django basics" / "W01 Web and Django basics.pdf"

    def test_a_file_you_edited_is_not_replaced(self):
        self.sync()
        self.slides().write_text("my highlights")
        self.sync()
        self.assertEqual(self.slides().read_text(), "my highlights")

    def test_a_copy_of_unknown_origin_is_never_replaced(self):
        self.sync()
        (self.root / scele.SYNC_RECORD).unlink()
        self.slides().write_text("my highlights")
        self.sync()
        self.assertEqual(self.slides().read_text(), "my highlights")
        self.assertTrue(self.slides().with_name("W01 Web and Django basics (new).pdf").exists())

    def test_same_name_in_one_section_keeps_both(self):
        dev("add-material?course=101&name=Part%20A&file=Same%20name.pdf")
        dev("add-material?course=101&name=Part%20B&file=Same%20name.pdf")
        self.sync()
        section = next(self.root.glob("PBP KI/Week 8*"))
        self.assertTrue((section / "Same name.pdf").exists())
        self.assertTrue((section / "Same name (2).pdf").exists())
        self.assertIn("Downloaded 0 new", self.sync())

    def lecturer_updates_the_slides(self):
        call = self.cli.call

        def updated(fn, **params):
            answer = call(fn, **params)
            for section in answer if fn == "core_course_get_contents" else []:
                for f in (f for m in section["modules"] for f in m.get("contents", [])):
                    if f["filename"] == self.slides().name:
                        f["timemodified"] += 3600
            return answer
        self.cli.call = updated

    def assert_the_update_replaces_the_old_file(self):
        before = self.slides().stat().st_mtime
        self.lecturer_updates_the_slides()
        self.sync()
        self.assertEqual([p.name for p in self.root.rglob("*(new)*")], [])
        self.assertEqual(self.slides().stat().st_mtime, before + 3600)

    def test_stopping_halfway_remembers_what_is_already_there(self):
        download, done = scele.download, []

        def stopped_at_the_third(cli, f, dest):
            if len(done) == 2:
                raise KeyboardInterrupt
            download(cli, f, dest)
            done.append(dest)
        with mock.patch.object(scele, "download", stopped_at_the_third), self.assertRaises(KeyboardInterrupt):
            self.sync()
        self.assertIn(self.slides(), done)
        self.assert_the_update_replaces_the_old_file()

    def test_a_download_whose_record_was_lost_is_recognised(self):
        self.sync()
        (self.root / scele.SYNC_RECORD).unlink()  # the computer went off before it was written
        self.assertIn("Downloaded 0 new", self.sync())
        self.assert_the_update_replaces_the_old_file()

    def test_a_full_disk_leaves_no_half_file_and_says_so(self):
        get = self.cli.s.get

        def full(url, **kw):
            answer = get(url, **kw)
            answer.iter_content = lambda size: (_ for _ in ()).throw(OSError(28, "No space left on device"))
            return answer
        self.cli.s.get = full
        self.assertIn("No space left on device", self.sync())
        self.assertEqual([p.name for p in self.root.rglob("*") if p.is_file()], [])


if __name__ == "__main__":
    unittest.main()
