import asyncio
import json
import logging
import os
from pathlib import Path
from typing import Any, Dict, Set

from aiohttp import WSMsgType, web

from rtj_feed import RTJQuoteFeed
from storage import HistoryStorage

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("server")

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
DB_PATH = os.environ.get("DB_PATH", str(BASE_DIR / "data" / "history.db"))


class GoldCompareApp:
    def __init__(self):
        self.storage = HistoryStorage(DB_PATH)
        self.clients: Set[web.WebSocketResponse] = set()
        self.feed = RTJQuoteFeed(on_update=self.on_feed_update)

    async def on_feed_update(self, snapshot: Dict[str, Any]) -> None:
        saved = self.storage.record_snapshot(snapshot)
        if saved and snapshot.get("derived"):
            quotes = snapshot["quotes"]
            fx = quotes["USDCNH"]
            fx_ask = float(fx["ask"])
            fx_bid = float(fx["bid"]) if fx.get("bid") is not None else fx_ask
            fx_last = float(fx["last"]) if fx.get("last") is not None else fx_ask
            snapshot["tickPoint"] = {
                "ts": snapshot["serverTime"],
                "auAsk": float(quotes["Au99.99"]["ask"]),
                "xauAsk": float(quotes["XAU"]["ask"]),
                "fxAsk": fx_ask,
                "fxLast": fx_last,
                "fxMid": (fx_ask + fx_bid) / 2.0,
            }

        if not self.clients:
            return

        payload = json.dumps(snapshot, ensure_ascii=False)
        stale = []
        for ws in list(self.clients):
            try:
                await ws.send_str(payload)
            except Exception:
                stale.append(ws)
        for ws in stale:
            self.clients.discard(ws)

    async def handle_index(self, request: web.Request) -> web.FileResponse:
        return web.FileResponse(STATIC_DIR / "index.html")

    async def handle_snapshot(self, request: web.Request) -> web.Response:
        return web.json_response(self.feed.get_snapshot())

    async def handle_history(self, request: web.Request) -> web.Response:
        range_key = request.query.get("range", "30m")
        try:
            max_points = min(max(int(request.query.get("maxPoints", "600")), 50), 2000)
        except ValueError:
            max_points = 600
        data = self.storage.query_history(range_key=range_key, max_points=max_points)
        return web.json_response(data)

    async def handle_export_csv(self, request: web.Request) -> web.Response:
        range_key = request.query.get("range", "24h")
        fx_mode = request.query.get("fxMode", "ask")
        csv_text = self.storage.export_csv(range_key=range_key, fx_mode=fx_mode)
        filename = f"gold_compare_{range_key}_{fx_mode}.csv"
        return web.Response(
            text="\ufeff" + csv_text,
            headers={
                "Content-Type": "text/csv; charset=utf-8",
                "Content-Disposition": f'attachment; filename="{filename}"',
            },
        )

    async def handle_health(self, request: web.Request) -> web.Response:
        snap = self.feed.get_snapshot()
        return web.json_response(
            {
                "ok": True,
                "feedStatus": snap["status"],
                "clients": len(self.clients),
                "hasAllQuotes": snap["derived"] is not None,
            }
        )

    async def handle_ws(self, request: web.Request) -> web.WebSocketResponse:
        ws = web.WebSocketResponse(heartbeat=25)
        await ws.prepare(request)
        self.clients.add(ws)
        logger.info("Client connected (total=%d)", len(self.clients))
        try:
            await ws.send_str(json.dumps(self.feed.get_snapshot(), ensure_ascii=False))
            async for msg in ws:
                if msg.type == WSMsgType.TEXT and msg.data == "ping":
                    await ws.send_str(json.dumps({"type": "pong"}))
                elif msg.type in (WSMsgType.ERROR, WSMsgType.CLOSE):
                    break
        finally:
            self.clients.discard(ws)
            logger.info("Client disconnected (total=%d)", len(self.clients))
        return ws

    async def on_startup(self, app: web.Application) -> None:
        self.feed.start()

    async def on_cleanup(self, app: web.Application) -> None:
        await self.feed.stop()
        for ws in list(self.clients):
            await ws.close()
        self.storage.close()

    def build_app(self) -> web.Application:
        app = web.Application()
        app.router.add_get("/", self.handle_index)
        app.router.add_get("/ws", self.handle_ws)
        app.router.add_get("/api/snapshot", self.handle_snapshot)
        app.router.add_get("/api/history", self.handle_history)
        app.router.add_get("/api/export.csv", self.handle_export_csv)
        app.router.add_get("/api/health", self.handle_health)
        app.router.add_static("/static", STATIC_DIR, show_index=False)
        app.on_startup.append(self.on_startup)
        app.on_cleanup.append(self.on_cleanup)
        return app


def main() -> None:
    default_host = "0.0.0.0" if "PORT" in os.environ else "127.0.0.1"
    host = os.environ.get("HOST", default_host)
    port = int(os.environ.get("PORT", "8765"))
    controller = GoldCompareApp()
    app = controller.build_app()
    logger.info("Starting Gold Price Compare server at http://%s:%d (db=%s)", host, port, DB_PATH)
    web.run_app(app, host=host, port=port, print=None)


if __name__ == "__main__":
    main()
