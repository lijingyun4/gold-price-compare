import asyncio
import logging
import struct
import time
from typing import Any, Callable, Dict, List, Optional

import aiohttp
from cryptography.hazmat.primitives import padding
from cryptography.hazmat.primitives.ciphers import Cipher, modes

try:
    from cryptography.hazmat.decrepit.ciphers.algorithms import Blowfish
except ImportError:
    from cryptography.hazmat.primitives.ciphers.algorithms import Blowfish

logger = logging.getLogger("rtj_feed")

WS_URL = "wss://rtjwbqt.ytj9999.com:8443/gateway"
ORIGIN = "https://i.jzj9999.com"
APPTYPE = "rtj"
VERIFYCODE = "plaintract"
KEY = b"tdc5%y4yaU@xFi"
IV = b"5X4f$^hp"

TROY_OZ_TO_GRAM = 31.1034768
SUBSCRIBE_CODES = ["Au99.99", "XAU", "USDCNH"]


def _encode_varint(val: int) -> bytes:
    out = bytearray()
    if val < 0:
        val += 1 << 64
    while True:
        b = val & 0x7F
        val >>= 7
        if val:
            out.append(b | 0x80)
        else:
            out.append(b)
            break
    return bytes(out)


def _encode_sint32(val: int) -> bytes:
    zz = (val << 1) ^ (val >> 31)
    return _encode_varint(zz & 0xFFFFFFFF)


def _encode_field_varint(field_no: int, val: int) -> bytes:
    return _encode_varint((field_no << 3) | 0) + _encode_varint(val)


def _encode_field_sint32(field_no: int, val: int) -> bytes:
    return _encode_varint((field_no << 3) | 0) + _encode_sint32(val)


def _encode_field_bytes(field_no: int, data: bytes) -> bytes:
    return _encode_varint((field_no << 3) | 2) + _encode_varint(len(data)) + data


def _make_auth_token() -> bytes:
    plaintext = f"{VERIFYCODE}{APPTYPE}{int(time.time() * 1000)}".encode("utf-8")
    padder = padding.PKCS7(64).padder()
    padded = padder.update(plaintext) + padder.finalize()
    cipher = Cipher(Blowfish(KEY), modes.CBC(IV))
    enc = cipher.encryptor()
    return enc.update(padded) + enc.finalize()


def build_auth_msg(seq: int) -> bytes:
    auth_req = _encode_field_bytes(1, APPTYPE.encode("utf-8")) + _encode_field_bytes(2, _make_auth_token())
    req = _encode_field_bytes(5, auth_req)
    return _encode_field_varint(1, 32) + _encode_field_sint32(2, seq) + _encode_field_bytes(4, req)


def build_heartbeat_msg(seq: int) -> bytes:
    return _encode_field_varint(1, 16) + _encode_field_sint32(2, seq) + _encode_field_bytes(4, b"")


def build_subscribe_msg(seq: int, codes: List[str]) -> bytes:
    parts = [_encode_field_bytes(1, c.encode("utf-8")) for c in codes]
    parts.append(_encode_field_bytes(2, _encode_varint(0)))  # QuotationFreq.REALTIME = 0
    req = b"".join(parts)
    return _encode_field_varint(1, 18) + _encode_field_sint32(2, seq) + _encode_field_bytes(4, req)


def _read_varint(buf: bytes, pos: int):
    result = 0
    shift = 0
    while True:
        b = buf[pos]
        pos += 1
        result |= (b & 0x7F) << shift
        if not (b & 0x80):
            return result, pos
        shift += 7


def _decode_zigzag(val: int) -> int:
    return (val >> 1) ^ -(val & 1)


def _skip_field(buf: bytes, pos: int, wire_type: int) -> int:
    if wire_type == 0:
        _, pos = _read_varint(buf, pos)
        return pos
    if wire_type == 1:
        return pos + 8
    if wire_type == 2:
        length, pos = _read_varint(buf, pos)
        return pos + length
    if wire_type == 5:
        return pos + 4
    raise ValueError(f"Unknown wire type: {wire_type}")


def _decode_realtime_field(buf: bytes) -> Dict[str, Any]:
    pos = 0
    end = len(buf)
    res: Dict[str, Any] = {"askPrice": [], "bidPrice": []}
    while pos < end:
        tag, pos = _read_varint(buf, pos)
        field_no = tag >> 3
        wt = tag & 7
        if field_no == 1 and wt == 1:
            res["last"] = struct.unpack_from("<d", buf, pos)[0]
            pos += 8
        elif field_no == 2:
            if wt == 2:
                ln, pos = _read_varint(buf, pos)
                sub_end = pos + ln
                while pos < sub_end:
                    res["askPrice"].append(struct.unpack_from("<d", buf, pos)[0])
                    pos += 8
            elif wt == 1:
                res["askPrice"].append(struct.unpack_from("<d", buf, pos)[0])
                pos += 8
            else:
                pos = _skip_field(buf, pos, wt)
        elif field_no == 4:
            if wt == 2:
                ln, pos = _read_varint(buf, pos)
                sub_end = pos + ln
                while pos < sub_end:
                    res["bidPrice"].append(struct.unpack_from("<d", buf, pos)[0])
                    pos += 8
            elif wt == 1:
                res["bidPrice"].append(struct.unpack_from("<d", buf, pos)[0])
                pos += 8
            else:
                pos = _skip_field(buf, pos, wt)
        elif field_no == 11 and wt == 1:
            res["updown"] = struct.unpack_from("<d", buf, pos)[0]
            pos += 8
        elif field_no == 12 and wt == 1:
            res["updownRate"] = struct.unpack_from("<d", buf, pos)[0]
            pos += 8
        else:
            pos = _skip_field(buf, pos, wt)
    return res


def _decode_quotation_field(buf: bytes) -> Dict[str, Any]:
    pos = 0
    end = len(buf)
    res: Dict[str, Any] = {}
    while pos < end:
        tag, pos = _read_varint(buf, pos)
        field_no = tag >> 3
        wt = tag & 7
        if field_no == 1 and wt == 2:
            ln, pos = _read_varint(buf, pos)
            res["code"] = buf[pos : pos + ln].decode("utf-8", errors="replace")
            pos += ln
        elif field_no == 2 and wt == 0:
            res["freq"], pos = _read_varint(buf, pos)
        elif field_no == 3 and wt == 1:
            res["quoteTime"] = struct.unpack_from("<Q", buf, pos)[0]
            pos += 8
        elif field_no == 7 and wt == 2:
            ln, pos = _read_varint(buf, pos)
            res["rt"] = _decode_realtime_field(buf[pos : pos + ln])
            pos += ln
        elif field_no == 8 and wt == 1:
            res["open"] = struct.unpack_from("<d", buf, pos)[0]
            pos += 8
        elif field_no == 9 and wt == 1:
            res["high"] = struct.unpack_from("<d", buf, pos)[0]
            pos += 8
        elif field_no == 10 and wt == 1:
            res["low"] = struct.unpack_from("<d", buf, pos)[0]
            pos += 8
        elif field_no == 13 and wt == 1:
            res["preClose"] = struct.unpack_from("<d", buf, pos)[0]
            pos += 8
        else:
            pos = _skip_field(buf, pos, wt)
    return res


def _decode_quotation_response(buf: bytes) -> Dict[str, Any]:
    pos = 0
    end = len(buf)
    res: Dict[str, Any] = {"quotation": []}
    while pos < end:
        tag, pos = _read_varint(buf, pos)
        field_no = tag >> 3
        wt = tag & 7
        if field_no == 1 and wt == 2:
            ln, pos = _read_varint(buf, pos)
            res["quotation"].append(_decode_quotation_field(buf[pos : pos + ln]))
            pos += ln
        elif field_no == 3 and wt == 0:
            v, pos = _read_varint(buf, pos)
            res["errCode"] = _decode_zigzag(v)
        elif field_no == 5 and wt == 2:
            ln, pos = _read_varint(buf, pos)
            res["auth"] = True
            pos += ln
        elif field_no == 16 and wt == 2:
            ln, pos = _read_varint(buf, pos)
            res["msg"] = buf[pos : pos + ln].decode("utf-8", errors="replace")
            pos += ln
        else:
            pos = _skip_field(buf, pos, wt)
    return res


def decode_quotation_msg(buf: bytes) -> Dict[str, Any]:
    pos = 0
    end = len(buf)
    res: Dict[str, Any] = {"response": []}
    while pos < end:
        tag, pos = _read_varint(buf, pos)
        field_no = tag >> 3
        wt = tag & 7
        if field_no == 1 and wt == 0:
            res["msgid"], pos = _read_varint(buf, pos)
        elif field_no == 2 and wt == 0:
            v, pos = _read_varint(buf, pos)
            res["seq"] = _decode_zigzag(v)
        elif field_no == 5 and wt == 2:
            ln, pos = _read_varint(buf, pos)
            res["response"].append(_decode_quotation_response(buf[pos : pos + ln]))
            pos += ln
        elif field_no == 9 and wt == 2:
            ln, pos = _read_varint(buf, pos)
            res["jsonResp"] = buf[pos : pos + ln].decode("utf-8", errors="replace")
            pos += ln
        elif field_no == 17 and wt == 2:
            ln, pos = _read_varint(buf, pos)
            res["errMsg"] = buf[pos : pos + ln].decode("utf-8", errors="replace")
            pos += ln
        else:
            pos = _skip_field(buf, pos, wt)
    return res


def compute_snapshot(quotes: Dict[str, Dict[str, Any]], status: str, error: Optional[str] = None) -> Dict[str, Any]:
    au = quotes.get("Au99.99")
    xau = quotes.get("XAU")
    fx = quotes.get("USDCNH")

    derived = None
    if au and xau and fx and au.get("ask") and xau.get("ask") and fx.get("ask"):
        au_ask = float(au["ask"])
        xau_ask = float(xau["ask"])
        fx_ask = float(fx["ask"])
        fx_bid = float(fx["bid"]) if fx.get("bid") else fx_ask
        fx_last = float(fx["last"]) if fx.get("last") else fx_ask
        fx_mid = (fx_ask + fx_bid) / 2.0

        def _calc(rate: float) -> Dict[str, float]:
            xau_rmb = xau_ask * rate / TROY_OZ_TO_GRAM
            spread = au_ask - xau_rmb
            spread_pct = (spread / xau_rmb * 100.0) if xau_rmb else 0.0
            return {
                "fxRate": round(rate, 5),
                "xauRmbAsk": round(xau_rmb, 4),
                "spread": round(spread, 4),
                "spreadPct": round(spread_pct, 4),
            }

        derived = {
            "troyOzToGram": TROY_OZ_TO_GRAM,
            "modes": {
                "ask": _calc(fx_ask),
                "last": _calc(fx_last),
                "mid": _calc(fx_mid),
            },
        }

    return {
        "type": "snapshot",
        "serverTime": int(time.time() * 1000),
        "status": status,
        "error": error,
        "source": "https://i.jzj9999.com/quoteh5",
        "quotes": {
            "Au99.99": au,
            "XAU": xau,
            "USDCNH": fx,
        },
        "derived": derived,
    }


class RTJQuoteFeed:
    def __init__(self, on_update: Callable[[Dict[str, Any]], Any]):
        self.on_update = on_update
        self.quotes: Dict[str, Dict[str, Any]] = {}
        self.status: str = "connecting"
        self.last_error: Optional[str] = None
        self._stop_event = asyncio.Event()
        self._task: Optional[asyncio.Task] = None
        self._seq = 0

    def get_snapshot(self) -> Dict[str, Any]:
        return compute_snapshot(self.quotes, self.status, self.last_error)

    def start(self) -> None:
        self._stop_event.clear()
        self._task = asyncio.create_task(self._run_loop())

    async def stop(self) -> None:
        self._stop_event.set()
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass

    def _next_seq(self) -> int:
        val = self._seq
        self._seq += 1
        return val

    async def _emit(self) -> None:
        snap = self.get_snapshot()
        res = self.on_update(snap)
        if asyncio.iscoroutine(res):
            await res

    def _apply_quote(self, q: Dict[str, Any]) -> bool:
        code = q.get("code")
        if code not in SUBSCRIBE_CODES:
            return False
        rt = q.get("rt") or {}
        ask_list = rt.get("askPrice") or []
        bid_list = rt.get("bidPrice") or []
        ask = ask_list[0] if ask_list else None
        bid = bid_list[0] if bid_list else None
        last = rt.get("last")

        prev = self.quotes.get(code, {})
        updated = {
            "code": code,
            "ask": ask if ask is not None else prev.get("ask"),
            "bid": bid if bid is not None else prev.get("bid"),
            "last": last if last is not None else prev.get("last"),
            "high": q.get("high") if q.get("high") is not None else prev.get("high"),
            "low": q.get("low") if q.get("low") is not None else prev.get("low"),
            "open": q.get("open") if q.get("open") is not None else prev.get("open"),
            "preClose": q.get("preClose") if q.get("preClose") is not None else prev.get("preClose"),
            "updown": rt.get("updown") if rt.get("updown") is not None else prev.get("updown"),
            "updownRate": rt.get("updownRate") if rt.get("updownRate") is not None else prev.get("updownRate"),
            "quoteTime": q.get("quoteTime") if q.get("quoteTime") is not None else prev.get("quoteTime"),
            "receivedAt": int(time.time() * 1000),
        }
        if code == "USDCNH" and updated.get("ask") is not None and updated.get("bid") is not None:
            updated["mid"] = round((updated["ask"] + updated["bid"]) / 2.0, 5)
        self.quotes[code] = updated
        return True

    async def _heartbeat_loop(self, ws: aiohttp.ClientWebSocketResponse) -> None:
        try:
            while not ws.closed and not self._stop_event.is_set():
                await asyncio.sleep(20)
                if ws.closed:
                    break
                await ws.send_bytes(build_heartbeat_msg(self._next_seq()))
        except asyncio.CancelledError:
            pass
        except Exception as exc:
            logger.debug("Heartbeat stopped: %s", exc)

    async def _run_loop(self) -> None:
        backoff = 1.0
        timeout = aiohttp.ClientTimeout(total=None, sock_connect=10)
        headers = {"Origin": ORIGIN, "User-Agent": "Mozilla/5.0"}

        while not self._stop_event.is_set():
            hb_task: Optional[asyncio.Task] = None
            try:
                self.status = "connecting"
                await self._emit()
                async with aiohttp.ClientSession(timeout=timeout) as session:
                    async with session.ws_connect(WS_URL, headers=headers, heartbeat=None) as ws:
                        self._seq = 0
                        await ws.send_bytes(build_auth_msg(self._next_seq()))

                        authed = False
                        async for msg in ws:
                            if msg.type == aiohttp.WSMsgType.BINARY:
                                decoded = decode_quotation_msg(msg.data)
                                msgid = decoded.get("msgid")
                                if msgid == 32 and not authed:
                                    responses = decoded.get("response") or []
                                    if any(r.get("auth") for r in responses):
                                        authed = True
                                        backoff = 1.0
                                        self.status = "connected"
                                        self.last_error = None
                                        logger.info("Authenticated with RTJ WebSocket gateway")
                                        await ws.send_bytes(build_subscribe_msg(self._next_seq(), SUBSCRIBE_CODES))
                                        hb_task = asyncio.create_task(self._heartbeat_loop(ws))
                                        await self._emit()
                                    else:
                                        raise RuntimeError(f"Auth rejected: {decoded}")
                                else:
                                    changed = False
                                    for resp in decoded.get("response") or []:
                                        for q in resp.get("quotation") or []:
                                            if self._apply_quote(q):
                                                changed = True
                                    if changed:
                                        await self._emit()
                            elif msg.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.ERROR):
                                break
            except asyncio.CancelledError:
                break
            except Exception as exc:
                self.last_error = str(exc)
                logger.warning("RTJ WebSocket error: %s", exc)
            finally:
                if hb_task:
                    hb_task.cancel()
                    try:
                        await hb_task
                    except asyncio.CancelledError:
                        pass

            if self._stop_event.is_set():
                break

            self.status = "reconnecting"
            await self._emit()
            await asyncio.sleep(backoff)
            backoff = min(backoff * 1.8, 15.0)
