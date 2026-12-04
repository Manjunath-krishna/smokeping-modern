"""Local regression checks using temporary files, an isolated database and no network."""

import io
import os
import sqlite3
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

UI = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(UI / "admin"), str(UI / "trace")]

import alerts
import auth
import transports
import history
import monitor
import settings


class OriginTests(unittest.TestCase):
    def test_cleared_saved_origin_allows_loopback(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(settings, "STATE", Path(directory)):
            (Path(directory) / "sign-in-origin").write_text("")
            with patch.dict(os.environ, {"HTTP_HOST": "localhost:8080", "HTTP_ORIGIN": "http://localhost:8080"}, clear=True):
                self.assertEqual(auth.configured_origin(), "")
                auth.verify_origin()

    def test_proxy_default_port_is_equivalent(self):
        with patch.dict(os.environ, {"SMOKEPING_PUBLIC_ORIGIN": "https://Example.com:443",
                                     "HTTP_HOST": "example.com:443", "HTTP_ORIGIN": "https://example.com"}):
            self.assertEqual(auth.configured_origin(), "https://example.com")
            auth.verify_origin()
            with patch.dict(os.environ, {"HTTP_HOST": "localhost"}), self.assertRaises(settings.RequestError):
                auth.verify_origin()

    def test_invalid_configured_port(self):
        with patch.dict(os.environ, {"SMOKEPING_PUBLIC_ORIGIN": "https://example.com:99999"}):
            with self.assertRaises(ValueError):
                auth.configured_origin()


class RequestTests(unittest.TestCase):
    def request(self, length, media_type):
        headers = {"CONTENT_LENGTH": str(length), "CONTENT_TYPE": media_type, "HTTP_X_SMOKEPING_ADMIN": "1"}
        with patch.dict(os.environ, headers), patch.object(sys, "stdin", SimpleNamespace(buffer=io.BytesIO(b"{}"))):
            return settings.request_json()

    def test_json_charset(self):
        self.assertEqual(self.request(2, "application/json; charset=utf-8"), {})

    def test_incomplete_request(self):
        with self.assertRaisesRegex(ValueError, "Incomplete"):
            self.request(3, "application/json")

    def test_unexpected_media_type(self):
        with self.assertRaises(settings.RequestError):
            self.request(2, "text/plain")


class TraceTests(unittest.TestCase):
    def test_invalid_cursor_has_no_side_effects(self):
        env = {"REQUEST_METHOD": "POST", "HTTP_X_SMOKEPING_TRACE": "request", "QUERY_STRING": "target=peer&before=bad"}
        with (patch.dict(os.environ, env), patch.object(auth, "require_session"), patch.object(auth, "verify_origin"),
              patch.object(history, "configured_targets", return_value={"peer": "127.0.0.1"}),
              patch.object(history, "enqueue_manual") as enqueue, redirect_stdout(io.StringIO()) as output):
            history.cgi_main()
        self.assertIn("400 Bad Request", output.getvalue())
        enqueue.assert_not_called()

    def test_inflight_check_preserves_newer_manual_request(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(history, "DATA", Path(directory)):
            history.initialize()
            db = sqlite3.connect(Path(directory) / "traceroute.sqlite3")
            try:
                with db:
                    db.execute("INSERT INTO requests VALUES ('peer', 101)")
                result = (None, [], [], "failed")
                history.store_check("peer", "127.0.0.1", 100, result)
                self.assertEqual(db.execute("SELECT count(*) FROM requests").fetchone()[0], 1)
                history.store_check("peer", "127.0.0.1", 102, result)
                self.assertEqual(db.execute("SELECT count(*) FROM requests").fetchone()[0], 0)
            finally:
                db.close()


class NotificationTests(unittest.TestCase):
    def test_address_policy(self):
        with patch.dict(os.environ, {"SMOKEPING_ALLOW_PRIVATE_NOTIFICATIONS": "0"}):
            self.assertFalse(transports.permitted_destination("127.0.0.1"))
            self.assertFalse(transports.permitted_destination("::ffff:127.0.0.1"))
        with patch.dict(os.environ, {"SMOKEPING_ALLOW_PRIVATE_NOTIFICATIONS": "1"}):
            self.assertTrue(transports.permitted_destination("127.0.0.1"))
            self.assertFalse(transports.permitted_destination("0.0.0.0"))
            self.assertFalse(transports.permitted_destination("ff02::1"))

    def test_transient_delivery_failures_retry_then_finish(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(settings, "STATE", Path(directory)):
            alerts.initialize()
            db = alerts.connect()
            try:
                with db:
                    channel_id = alerts.save_channel(db, {"kind": "webhook", "name": "Example",
                                                         "endpoint": "https://example.test/notify", "enabled": True})
                    alerts.mutate(db, {"action": "test-channel", "id": channel_id})
                failure = transports.DeliveryError("Temporary failure", retry=True)
                with patch.object(alerts, "send", side_effect=failure) as send:
                    for expected, delay in [(1, 30), (2, 60), (3, 0)]:
                        with db:
                            db.execute("UPDATE deliveries SET next_try=0")
                        with patch.object(alerts.time, "time", return_value=1000):
                            self.assertTrue(alerts.deliver())
                        row = db.execute("SELECT attempts, next_try, state FROM deliveries").fetchone()
                        self.assertEqual(tuple(row), (expected, 1000 + delay, "queued" if delay else "failed"))
                    self.assertFalse(alerts.deliver())
                    self.assertEqual(send.call_count, 3)
            finally:
                db.close()


class SampleTests(unittest.TestCase):
    def test_transient_failure_retries_same_archive(self):
        info = 'step = 300\nlast_update = 1000\nds[loss].last_ds = "1"\nds[ping1].last_ds = "0.1"'
        target = {"id": "peer", "address": "127.0.0.1"}
        cache = {}
        with tempfile.TemporaryDirectory() as directory, patch.object(settings, "DATA", Path(directory)):
            (Path(directory) / "peer.rrd").touch()
            with patch.object(monitor, "rrdtool", side_effect=["", info]) as read:
                self.assertIsNone(monitor.read_sample(target, cache))
                self.assertEqual(monitor.read_sample(target, cache)["loss"], 100)
                self.assertEqual(monitor.read_sample(target, cache)["last_measurement"], 1000)
                self.assertEqual(read.call_count, 2)


if __name__ == "__main__":
    unittest.main()
