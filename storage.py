import csv
import io
import os
import sqlite3
import time
from typing import Any, Dict, List, Optional

from rtj_feed import TROY_OZ_TO_GRAM

RANGE_SECONDS = {
    "5m": 5 * 60,
    "30m": 30 * 60,
    "2h": 2 * 3600,
    "24h": 24 * 3600,
    "all": None,
}

MAX_RETENTION_SECONDS = 7 * 24 * 3600


class HistoryStorage:
    def __init__(self, db_path: str):
        os.makedirs(os.path.dirname(db_path), exist_ok=True)
        self.db_path = db_path
        self._conn = sqlite3.connect(db_path, check_same_thread=False)
        self._conn.execute("PRAGMA journal_mode=WAL;")
        self._conn.execute("PRAGMA synchronous=NORMAL;")
        self._conn.execute(
            """
            CREATE TABLE IF NOT EXISTS ticks (
                ts INTEGER PRIMARY KEY,
                au_ask REAL NOT NULL,
                au_bid REAL,
                xau_ask REAL NOT NULL,
                xau_bid REAL,
                fx_ask REAL NOT NULL,
                fx_last REAL NOT NULL,
                fx_mid REAL NOT NULL
            )
            """
        )
        self._conn.commit()
        self._last_saved_ts: int = 0
        self._last_prune_ts: int = int(time.time())

    def close(self) -> None:
        self._conn.close()

    def record_snapshot(self, snapshot: Dict[str, Any]) -> bool:
        quotes = snapshot.get("quotes") or {}
        au = quotes.get("Au99.99")
        xau = quotes.get("XAU")
        fx = quotes.get("USDCNH")
        if not (au and xau and fx):
            return False
        if au.get("ask") is None or xau.get("ask") is None or fx.get("ask") is None:
            return False

        now_sec = int(time.time())
        if now_sec <= self._last_saved_ts:
            return False

        fx_ask = float(fx["ask"])
        fx_bid = float(fx["bid"]) if fx.get("bid") is not None else fx_ask
        fx_last = float(fx["last"]) if fx.get("last") is not None else fx_ask
        fx_mid = (fx_ask + fx_bid) / 2.0

        self._conn.execute(
            """
            INSERT OR REPLACE INTO ticks (ts, au_ask, au_bid, xau_ask, xau_bid, fx_ask, fx_last, fx_mid)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                now_sec,
                float(au["ask"]),
                float(au["bid"]) if au.get("bid") is not None else None,
                float(xau["ask"]),
                float(xau["bid"]) if xau.get("bid") is not None else None,
                fx_ask,
                fx_last,
                fx_mid,
            ),
        )
        self._conn.commit()
        self._last_saved_ts = now_sec

        if now_sec - self._last_prune_ts > 3600:
            cutoff = now_sec - MAX_RETENTION_SECONDS
            self._conn.execute("DELETE FROM ticks WHERE ts < ?", (cutoff,))
            self._conn.commit()
            self._last_prune_ts = now_sec

        return True

    def query_history(self, range_key: str = "30m", max_points: int = 600) -> Dict[str, Any]:
        seconds = RANGE_SECONDS.get(range_key, 30 * 60)
        cur = self._conn.cursor()
        if seconds is not None:
            since = int(time.time()) - seconds
            rows = cur.execute(
                """
                SELECT ts, au_ask, xau_ask, fx_ask, fx_last, fx_mid
                FROM ticks
                WHERE ts >= ?
                ORDER BY ts ASC
                """,
                (since,),
            ).fetchall()
        else:
            rows = cur.execute(
                """
                SELECT ts, au_ask, xau_ask, fx_ask, fx_last, fx_mid
                FROM ticks
                ORDER BY ts ASC
                """
            ).fetchall()

        total_count = len(rows)
        if total_count > max_points:
            step = total_count / float(max_points)
            sampled = []
            for i in range(max_points - 1):
                sampled.append(rows[int(i * step)])
            sampled.append(rows[-1])
            rows = sampled

        points: List[Dict[str, Any]] = [
            {
                "ts": r[0] * 1000,
                "auAsk": r[1],
                "xauAsk": r[2],
                "fxAsk": r[3],
                "fxLast": r[4],
                "fxMid": r[5],
            }
            for r in rows
        ]

        total_in_db = cur.execute("SELECT COUNT(*) FROM ticks").fetchone()[0]
        return {
            "range": range_key,
            "totalInDb": total_in_db,
            "returned": len(points),
            "points": points,
        }

    def export_csv(self, range_key: str = "24h", fx_mode: str = "ask") -> str:
        seconds = RANGE_SECONDS.get(range_key, 24 * 3600)
        cur = self._conn.cursor()
        if seconds is not None:
            since = int(time.time()) - seconds
            rows = cur.execute(
                """
                SELECT ts, au_ask, au_bid, xau_ask, xau_bid, fx_ask, fx_last, fx_mid
                FROM ticks WHERE ts >= ? ORDER BY ts ASC
                """,
                (since,),
            ).fetchall()
        else:
            rows = cur.execute(
                """
                SELECT ts, au_ask, au_bid, xau_ask, xau_bid, fx_ask, fx_last, fx_mid
                FROM ticks ORDER BY ts ASC
                """
            ).fetchall()

        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow(
            [
                "时间",
                "黄金9999销售(元/克)",
                "黄金9999回购(元/克)",
                "伦敦金销售(美元/盎司)",
                "伦敦金回购(美元/盎司)",
                "USDCNH销售汇率",
                "USDCNH最新汇率",
                "USDCNH中间汇率",
                f"伦敦金折合人民币销售({fx_mode},元/克)",
                f"实时价差(黄金9999-伦敦金,{fx_mode},元/克)",
                f"溢价率({fx_mode},%)",
            ]
        )

        fx_idx = {"ask": 5, "last": 6, "mid": 7}.get(fx_mode, 5)
        for r in rows:
            ts_str = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(r[0]))
            rate = r[fx_idx]
            xau_rmb = r[3] * rate / TROY_OZ_TO_GRAM
            spread = r[1] - xau_rmb
            pct = (spread / xau_rmb * 100.0) if xau_rmb else 0.0
            writer.writerow(
                [
                    ts_str,
                    f"{r[1]:.2f}",
                    f"{r[2]:.2f}" if r[2] is not None else "",
                    f"{r[3]:.2f}",
                    f"{r[4]:.2f}" if r[4] is not None else "",
                    f"{r[5]:.4f}",
                    f"{r[6]:.4f}",
                    f"{r[7]:.4f}",
                    f"{xau_rmb:.4f}",
                    f"{spread:.4f}",
                    f"{pct:.4f}",
                ]
            )
        return buf.getvalue()
