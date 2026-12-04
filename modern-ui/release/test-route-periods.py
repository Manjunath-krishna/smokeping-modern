import json
import sqlite3
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "trace"))
from history import SCHEMA
from route_history import PERIOD_PAGE, route_periods


class RoutePeriodsTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA)

    def record(self, hops, status="reached", destination="D"):
        route = None
        if hops:
            path = json.dumps(hops)
            key = json.dumps([destination, hops])
            self.db.execute("INSERT OR IGNORE INTO routes(target,address,destination,hops,fingerprint) "
                            "VALUES ('peer','peer.example',?,?,?)", (destination, path, key))
            route = self.db.execute("SELECT id FROM routes WHERE fingerprint=?", (key,)).fetchone()[0]
        self.db.execute("INSERT INTO checks(target,at,route_id,status,timings) "
                        "VALUES ('peer',(SELECT count(*)*300 FROM checks),?,?,'[]')", (route, status))

    def page(self, before=10**9):
        return route_periods(self.db, "peer", before - 1)

    def test_long_range_partial_replies_and_returning_route(self):
        for _ in range(75):
            self.record(["A", "B", "D"])
        self.record(["A", None, "D"])
        self.record(["A", "C", "D"])
        self.record(["A", "B", "D"])
        returned, switched, original = self.page()["periods"]
        self.assertEqual((original["count"], original["start"], original["end"], original["partial"]),
                         (76, 0, 75*300, 1))
        self.assertEqual(switched["hops"], [[2, "B", "C"]])
        self.assertNotIn("compare_at", switched)
        self.assertEqual(returned["hops"], [[2, "C", "B"]])
        self.assertEqual(returned["compare_at"], switched["start"])

    def test_failed_and_silent_checks_interrupt_observation(self):
        self.assertEqual(self.page()["periods"], [])
        self.record(["A", "D"])
        self.record([], "failed")
        self.record([None, None], "partial")
        self.record(["A", "D"])
        newest, gap, oldest = self.page()["periods"]
        self.assertTrue(gap["unobserved"])
        self.assertEqual(gap["count"], 2)
        self.assertNotIn("hops", newest)
        self.assertEqual(oldest["count"], 1)

    def test_different_replies_after_gap_begin_a_fresh_period(self):
        self.record(["A", "B", "D"])
        self.record([], "failed")
        self.record(["A", "C", "D"])
        newest, gap, _ = self.page()["periods"]
        self.assertTrue(gap["unobserved"])
        self.assertNotIn("hops", newest)
        self.assertNotIn("compare_at", newest)

    def test_path_length_changes_require_evidence_and_all_changes_are_returned(self):
        self.record(["A", "B", "D"])
        self.record(["A"], "partial")
        self.record(["A", "X", "Y", "D"])
        self.record(["A", "D"])
        shorter, longer, first = self.page()["periods"]
        self.assertEqual(first["count"], 2)
        self.assertEqual(longer["hops"], [[2, "B", "X"], [3, "D", "Y"], [4, None, "D"]])
        self.assertEqual(shorter["hops"], [[2, "X", "D"], [3, "Y", None], [4, "D", None]])

    def test_destination_change_and_paging_at_period_boundaries(self):
        for i in range(PERIOD_PAGE + 4):
            for _ in range(2):
                self.record(["A"], "partial", destination=str(i))
        first = self.page()
        older = self.page(first["next"])
        self.assertEqual(len(first["periods"]), PERIOD_PAGE)
        self.assertIsNone(older["next"])
        periods = first["periods"] + older["periods"]
        self.assertEqual(len({p["id"] for p in periods}), PERIOD_PAGE + 4)
        self.assertEqual(sum(p["count"] for p in periods), (PERIOD_PAGE + 4)*2)
        self.assertEqual(periods[-2]["destination"], ["0", "1"])
        self.assertEqual(periods[-2]["hops"], [])


if __name__ == "__main__":
    unittest.main()
