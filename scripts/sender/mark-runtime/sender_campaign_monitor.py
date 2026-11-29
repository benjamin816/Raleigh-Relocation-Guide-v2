"""Durable, read-only Sender campaign analytics for MARK.

The monitor never creates, schedules, edits, or sends a campaign.  It snapshots
aggregate campaign statistics and returns Slack messages for the host worker to
post.  A receipt is written only after the host confirms the Slack post, making
retries safe across process restarts.
"""
from __future__ import annotations

import html as html_lib
import json
import os
import re
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Callable
from zoneinfo import ZoneInfo

from youtube_private import dpapi

API_BASE = "https://api.sender.net/v2"
EASTERN = ZoneInfo("America/New_York")
FINAL_STATUSES = {"SENT"}
TRACKING_ENDPOINTS = {
    "sent": "emails-sent",
    "opens": "opens",
    "clicks": "clicks",
    "hard_bounces": "hard-bounces",
    "soft_bounces": "soft-bounces",
    "unsubscribes": "unsubscribes",
    "complaints": "complaints",
}


class SenderMonitorError(RuntimeError):
    def __init__(self, message="Sender monitor failed", *, stage=None, code=None):
        super().__init__(message)
        self.stage = stage
        self.code = code


class SenderRateLimit(SenderMonitorError):
    pass


class SenderNotFound(SenderMonitorError):
    pass


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat()


def parse_sender_time(value) -> datetime | None:
    if not value:
        return None
    text = str(value).strip().replace("Z", "+00:00")
    try:
        result = datetime.fromisoformat(text)
    except ValueError:
        return None
    # Sender account timestamps are Eastern when no offset is present.
    if result.tzinfo is None:
        result = result.replace(tzinfo=EASTERN)
    return result.astimezone(timezone.utc)


def _load_token(credential_path: Path) -> str:
    """Read PowerShell's current-user encrypted PSCredential in-process.

    Export-Clixml stores SecureString as a hex-encoded Windows DPAPI blob. Using
    the worker's established DPAPI helper avoids a fragile PowerShell child and
    keeps the plaintext credential only in this process' memory.
    """
    try:
        serialized = Path(credential_path).read_text(encoding="utf-8-sig")
    except OSError as exc:
        raise SenderMonitorError(stage="credential_read", code="credential_read_failed") from exc
    try:
        root = ET.fromstring(serialized)
    except ET.ParseError as exc:
        raise SenderMonitorError(stage="credential_xml_parse", code="credential_xml_invalid") from exc
    secure = root.find(".//{*}SS")
    if secure is None or not secure.text:
        raise SenderMonitorError(stage="credential_password_lookup", code="credential_password_missing")
    try:
        protected = bytes.fromhex(secure.text.strip())
    except ValueError as exc:
        raise SenderMonitorError(stage="credential_hex_decode", code="credential_hex_invalid") from exc
    try:
        clear = dpapi(protected, True)
    except OSError as exc:
        raise SenderMonitorError(stage="credential_dpapi_unprotect", code="credential_decrypt_failed") from exc
    try:
        token = clear.decode("utf-16-le").rstrip("\x00").strip()
    except UnicodeError as exc:
        raise SenderMonitorError(stage="credential_unicode_decode", code="credential_text_invalid") from exc
    if not token:
        raise SenderMonitorError(stage="credential_empty", code="credential_empty")
    return token


class SenderApi:
    """Small read-only client. Only GET is intentionally implemented."""

    def __init__(self, credential_path: Path, timeout: int = 20):
        self.credential_path = Path(credential_path)
        self.timeout = timeout
        self._token = None
        self.backoff_path = self.credential_path.parent / 'sender-api-backoff.json'

    def backoff_until(self):
        try:
            return float(json.loads(self.backoff_path.read_text(encoding='utf-8')).get('until', 0))
        except (OSError, ValueError):
            return 0


    def get(self, path: str) -> dict:
        import time
        if self.backoff_until() > time.time():
            raise SenderRateLimit('Sender shared cooldown active')
        if not self._token:
            self._token = _load_token(self.credential_path)
        request = urllib.request.Request(
            API_BASE + path,
            headers={"Authorization": "Bearer " + self._token, "Accept": "application/json"},
            method="GET",
        )
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                return json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            if exc.code == 429:
                import time
                from email.utils import parsedate_to_datetime
                retry = exc.headers.get('Retry-After', '') if exc.headers else ''
                try: seconds = max(1, float(retry))
                except ValueError:
                    try: seconds = max(1, parsedate_to_datetime(retry).timestamp() - time.time())
                    except (ValueError, TypeError, OverflowError): seconds = 120
                _atomic_json(self.backoff_path, {'until': max(self.backoff_until(), time.time() + seconds), 'reason': 'HTTP_429'})
                raise SenderRateLimit('Sender shared cooldown recorded') from exc
            if exc.code == 404:
                raise SenderNotFound("Sender endpoint returned 404") from exc
            raise SenderMonitorError(f"Sender HTTP {exc.code}") from exc
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as exc:
            raise SenderMonitorError(type(exc).__name__) from exc

    def campaign(self, campaign_id: str) -> dict:
        response = self.get(f"/campaigns/{campaign_id}")
        return response.get("data") or response

    def event_rows(self, campaign_id: str, endpoint: str) -> list[dict] | None:
        rows = []
        page = 1
        while True:
            try:
                response = self.get(f"/campaigns/{campaign_id}/{endpoint}?page={page}")
            except SenderNotFound:
                # Sender returns 404 for some optional zero-event analytics
                # endpoints. Preserve that as unavailable, never as a false zero.
                return None
            data = response.get("data") or []
            if isinstance(data, dict):
                data = [data]
            rows.extend(data)
            meta = response.get("meta") or {}
            if page >= int(meta.get("last_page") or 1):
                return rows
            page += 1


def _event_counts(rows: list[dict]) -> dict:
    ids = set()
    for row in rows:
        value = row.get("recipient_id") or row.get("subscriber_id") or row.get("email")
        if value:
            ids.add(str(value))
    return {"events": len(rows), "unique_recipients": len(ids) if ids else None}


def _content_attributes(campaign: dict, source_path: str | None = None) -> dict:
    markup = ""
    source = "sender_campaign"
    if source_path:
        try:
            markup = Path(source_path).read_text(encoding="utf-8")
            source = "approved_html"
        except (OSError, UnicodeError):
            pass
    if not markup:
        html_block = campaign.get("html") or {}
        if isinstance(html_block, dict):
            markup = html_block.get("html_content") or html_block.get("html_body") or ""
    if not markup:
        return {
            "source": "unknown",
            "word_count": None,
            "image_count": None,
            "cta_link_count": None,
            "unknown": ["word_count", "image_count", "cta_link_count"],
        }
    cleaned = re.sub(r"(?is)<(style|script)[^>]*>.*?</\1>", " ", markup)
    text = html_lib.unescape(re.sub(r"(?s)<[^>]+>", " ", cleaned))
    words = re.findall(r"\b[\w'’-]+\b", text)
    images = []
    for tag in re.findall(r"(?is)<img\b[^>]*>", markup):
        if re.search(r"(?i)(width|height)\s*=\s*['\"]?1(?:px)?['\"]?", tag):
            continue
        images.append(tag)
    links = []
    for href in re.findall(r"(?is)<a\b[^>]*href\s*=\s*['\"]([^'\"]+)", markup):
        lowered = href.casefold()
        if "unsubscribe" in lowered or "view_in_browser" in lowered or lowered.startswith("mailto:"):
            continue
        links.append(href)
    return {
        "source": source,
        "word_count": len(words),
        "image_count": len(images),
        "cta_link_count": len(set(links)),
        "unknown": [],
    }


def build_snapshot(api, campaign_id: str, item: dict, checked_at: datetime) -> dict:
    campaign = api.campaign(campaign_id)
    status = str(campaign.get("status") or "UNKNOWN").upper()
    metrics = {}
    if status in FINAL_STATUSES:
        for name, endpoint in TRACKING_ENDPOINTS.items():
            rows = api.event_rows(campaign_id, endpoint)
            metrics[name] = (_event_counts(rows) if rows is not None else
                             {"events": None, "unique_recipients": None,
                              "unavailable": "endpoint_404"})
    sent_count = campaign.get("sent_count")
    recipient_count = campaign.get("recipient_count")
    if sent_count is None and metrics.get("sent"):
        sent_count = metrics["sent"]["unique_recipients"] or metrics["sent"]["events"]
    hard_metric = metrics.get("hard_bounces") or {}
    soft_metric = metrics.get("soft_bounces") or {}
    hard = None if hard_metric.get("unavailable") else (hard_metric.get("unique_recipients") or 0)
    soft = None if soft_metric.get("unavailable") else (soft_metric.get("unique_recipients") or 0)
    delivered = (max(0, int(sent_count) - hard - soft)
                 if status in FINAL_STATUSES and sent_count is not None
                 and hard is not None and soft is not None else None)
    unique_opens = (metrics.get("opens") or {}).get("unique_recipients")
    unique_clicks = (metrics.get("clicks") or {}).get("unique_recipients")
    return {
        "schema_version": 1,
        "campaign_id": campaign_id,
        "campaign_url": item.get("sender_campaign_url"),
        "title": item.get("title") or campaign.get("title"),
        "status": status,
        "checked_at_utc": iso(checked_at),
        "sent_at_utc": iso(parse_sender_time(campaign.get("sent_time"))) if parse_sender_time(campaign.get("sent_time")) else None,
        "scheduled_at_sender": campaign.get("schedule_time"),
        "audience": {
            "group_ids": campaign.get("campaign_groups") or [],
            "intended_recipients": recipient_count,
            "sent": sent_count,
            "delivered_derived": delivered,
            "delivered_definition": "sent minus unique hard and soft bounces",
        },
        "engagement": {
            "opens_total_events": (metrics.get("opens") or {}).get("events"),
            "opens_unique_recipients": unique_opens,
            "open_rate_unique_over_delivered": (unique_opens / delivered) if unique_opens is not None and delivered else None,
            "clicks_total_events": (metrics.get("clicks") or {}).get("events"),
            "clicks_unique_recipients": unique_clicks,
            "click_rate_unique_over_delivered": (unique_clicks / delivered) if unique_clicks is not None and delivered else None,
            "unsubscribes_unique": (metrics.get("unsubscribes") or {}).get("unique_recipients"),
            "hard_bounces_unique": hard if status in FINAL_STATUSES else None,
            "soft_bounces_unique": soft if status in FINAL_STATUSES else None,
            "complaints_unique": (metrics.get("complaints") or {}).get("unique_recipients"),
        },
        "content": {
            "subject": campaign.get("subject") or None,
            "preheader": campaign.get("preheader") or None,
            **_content_attributes(campaign, item.get("newsletter_path")),
        },
        "caveats": [
            "Open tracking can be inflated by Apple Mail Privacy Protection and image prefetching.",
            "Rates use derived delivered recipients as the denominator, not scheduled audience size.",
            "A 125-person audience is a small sample; apparent differences may be noise.",
        ] + (["Some optional Sender analytics endpoints returned 404; affected metrics are reported as unavailable, not zero."]
             if any(value.get("unavailable") for value in metrics.values()) else []),
    }


def _atomic_json(path: Path, value) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(path.suffix + ".tmp")
    temp.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    temp.replace(path)


def _pct(value) -> str:
    return "not available" if value is None else f"{value * 100:.1f}%"


def _count(value) -> str:
    return "not available" if value is None else str(value)


def completion_message(snapshot: dict) -> str:
    audience = snapshot["audience"]
    return (
        f"{snapshot['title']}\n"
        f"Sender confirms the newsletter was sent to {_count(audience['sent'])} recipients. "
        f"Estimated delivered: {_count(audience['delivered_derived'])} "
        f"(sent minus hard and soft bounces). I'll include engagement in the next Monday recap."
    )


def weekly_message(snapshots: list[dict], window_start: datetime, window_end: datetime) -> str:
    lines = [
        "MARK's newsletter recap",
        "",
    ]
    # Windows strftime does not support %-d.
    lines[1] = "Prior week: " + window_start.astimezone(EASTERN).strftime("%b ") + str(window_start.astimezone(EASTERN).day) + "–" + (window_end - timedelta(seconds=1)).astimezone(EASTERN).strftime("%b ") + str((window_end - timedelta(seconds=1)).astimezone(EASTERN).day) + (window_end - timedelta(seconds=1)).astimezone(EASTERN).strftime(", %Y")
    for snapshot in snapshots:
        a, e, c = dict(snapshot["audience"]), dict(snapshot["engagement"]), dict(snapshot["content"])
        for key in ("sent", "delivered_derived"):
            a[key] = _count(a.get(key))
        for key in ("opens_unique_recipients", "clicks_unique_recipients", "unsubscribes_unique", "hard_bounces_unique", "soft_bounces_unique"):
            e[key] = _count(e.get(key))
        for key in ("word_count", "image_count", "cta_link_count"):
            c[key] = _count(c.get(key))
        lines.append(
            f"• {snapshot['title']}: sent {a['sent']}, estimated delivered {a['delivered_derived']}; "
            f"unique opens {e['opens_unique_recipients']} ({_pct(e['open_rate_unique_over_delivered'])}), "
            f"unique clicks {e['clicks_unique_recipients']} ({_pct(e['click_rate_unique_over_delivered'])}); "
            f"unsubscribes {e['unsubscribes_unique']}, hard/soft bounces {e['hard_bounces_unique']}/{e['soft_bounces_unique']}."
        )
        lines.append(
            f"  Content tracked: {c['word_count']} words, {c['image_count']} images, {c['cta_link_count']} distinct CTA links; sent {snapshot.get('scheduled_at_sender') or 'time unknown'}."
        )
    lines.append("Opens are directional because Apple Mail Privacy Protection can inflate them. With this small audience, I won't call a best practice from one issue; after several comparable sends I'll recommend one-variable tests.")
    return "\n".join(lines).replace("\x07", "•")


@dataclass
class PendingPost:
    receipt_key: str
    text: str


class SenderCampaignMonitor:
    def __init__(self, pipeline_state: Path, state_directory: Path, api=None, clock: Callable[[], datetime] = utc_now,
                 credential_path: Path | None = None):
        self.pipeline_state = Path(pipeline_state)
        self.state_directory = Path(state_directory) / "sender-analytics"
        candidates = []
        if os.environ.get("LOCALAPPDATA"):
            candidates.append(Path(os.environ["LOCALAPPDATA"]) / "RaleighGuide" / "sender-token.clixml")
        if os.environ.get("USERPROFILE"):
            candidates.append(Path(os.environ["USERPROFILE"]) / "AppData" / "Local" / "RaleighGuide" / "sender-token.clixml")
        candidates.append(Path.home() / "AppData" / "Local" / "RaleighGuide" / "sender-token.clixml")
        candidates.append(Path.home() / 'AppData/Local/Packages/OpenAI.Codex_2p2nqsd0c76g0/LocalCache/Local/RaleighGuide/sender-token.clixml')
        credential = Path(credential_path) if credential_path is not None else next((path for path in candidates if path.exists()), candidates[-1])
        self.api = api or SenderApi(credential)
        self.clock = clock
        self.receipts_path = self.state_directory / "reporting-receipts.json"

    def _receipts(self) -> dict:
        if not self.receipts_path.exists():
            return {}
        try:
            return json.loads(self.receipts_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return {}

    def _save_snapshot(self, snapshot: dict) -> None:
        stamp = snapshot["checked_at_utc"].replace(":", "-")
        folder = self.state_directory / "campaigns" / snapshot["campaign_id"]
        latest = folder / "latest.json"
        changed = True
        if latest.exists():
            try:
                previous = json.loads(latest.read_text(encoding="utf-8"))
                previous.pop("checked_at_utc", None)
                comparable = dict(snapshot)
                comparable.pop("checked_at_utc", None)
                changed = previous != comparable
            except (OSError, json.JSONDecodeError):
                pass
        if changed:
            _atomic_json(folder / f"snapshot-{stamp}.json", snapshot)
        _atomic_json(latest, snapshot)

    def collect(self) -> tuple[list[dict], list[PendingPost]]:
        now_value = self.clock().astimezone(timezone.utc)
        if hasattr(self.api, 'backoff_until') and self.api.backoff_until() > now_value.timestamp():
            return [], []
        state = json.loads(self.pipeline_state.read_text(encoding="utf-8-sig"))
        receipts = self._receipts()
        snapshots, posts = [], []
        for item in state.get("items", []):
            campaign_id = item.get("sender_campaign_id")
            if not campaign_id:
                continue
            cached_path = self.state_directory / 'campaigns' / str(campaign_id) / 'latest.json'
            cached = None
            if cached_path.exists():
                try: cached = json.loads(cached_path.read_text(encoding='utf-8'))
                except (OSError, ValueError): pass
            ttl = 21600 if cached and cached.get('status') in FINAL_STATUSES else 900
            stamp = parse_sender_time(cached.get('checked_at_utc')) if cached else None
            if cached and stamp and (now_value - stamp).total_seconds() < ttl:
                snapshot = cached
            else:
                snapshot = build_snapshot(self.api, str(campaign_id), item, now_value)
            snapshots.append(snapshot)
            self._save_snapshot(snapshot)
            key = f"completion:{campaign_id}"
            if snapshot["status"] in FINAL_STATUSES and key not in receipts:
                posts.append(PendingPost(key, completion_message(snapshot)))

        eastern_now = now_value.astimezone(EASTERN)
        current_monday = (eastern_now - timedelta(days=eastern_now.weekday())).replace(hour=0, minute=0, second=0, microsecond=0)
        due_at = current_monday.replace(hour=9)
        # Before 9 a.m. Monday, the latest due report is the prior Monday's.
        # Otherwise use this week's due window. This catches one missed report
        # after downtime without replaying a backlog of historical weeks.
        due_monday = current_monday if eastern_now >= due_at else current_monday - timedelta(days=7)
        window_end = due_monday
        window_start = window_end - timedelta(days=7)
        week_key = f"weekly:{window_start.date()}"
        if week_key not in receipts:
            eligible = []
            for snapshot in snapshots:
                sent_at = parse_sender_time(snapshot.get("sent_at_utc"))
                if sent_at and window_start.astimezone(timezone.utc) <= sent_at < window_end.astimezone(timezone.utc):
                    eligible.append(snapshot)
            if eligible:
                posts.append(PendingPost(week_key, weekly_message(eligible, window_start, window_end)))
            else:
                receipts[week_key] = {"status": "skipped_no_data", "recorded_at_utc": iso(now_value)}
                _atomic_json(self.receipts_path, receipts)
        return snapshots, posts

    def mark_posted(self, pending: PendingPost, slack_ts: str) -> None:
        receipts = self._receipts()
        receipts[pending.receipt_key] = {
            "status": "posted",
            "slack_ts": str(slack_ts),
            "posted_at_utc": iso(self.clock()),
        }
        _atomic_json(self.receipts_path, receipts)

