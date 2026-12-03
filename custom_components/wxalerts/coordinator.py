"""The WxAlerts feed coordinator.

One object owns the single MQTT connection to the wxalerts broker and all
alert, place and storm cell state. Entities subscribe to it through dispatcher
signals; no entity ever holds its own MQTT client.

The MQTT transport lives behind ``FeedClient`` so "where messages come from"
is one swappable object.
"""

from __future__ import annotations

import asyncio
import json
import logging
import ssl
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import timedelta
from typing import Any

import aiohttp
import aiomqtt
from aiomqtt.exceptions import MqttConnectError

from homeassistant.const import CONF_PASSWORD, CONF_USERNAME
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers import issue_registry as ir
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.dispatcher import async_dispatcher_send
from homeassistant.helpers.event import async_call_later, async_track_time_interval
from homeassistant.helpers.instance_id import async_get as async_get_instance_id
from homeassistant.util import dt as dt_util
from homeassistant.util.ssl import get_default_context

from .alerts_v2 import (
    account_segment,
    alert_key,
    from_api,
    merge_detail,
    parse_message,
    place_scope,
)
from .const import (
    CONF_TOPICS_VERSION,
    CONF_V2_ACCOUNT,
    CONF_V2_INSTANCE,
    CONF_V2_USER_ID,
    TOPICS_V1,
    TOPICS_V2,
    TOPIC_V2_ALERT_FMT,
    TOPIC_V2_ALERT_ROOT_FMT,
    TOPIC_V2_USER_PREFIX_FMT,
    TOPIC_V2_USER_WILDCARD_FMT,
    V2_ALERT_END_GRACE_SECONDS,
    V2_ALERT_STATUS_ACTIVE,
    FC_DAILY,
    FC_HOURLY,
    FC_ISSUED_AT,
    FC_SOURCE,
    FORECAST_STALE_SECONDS,
    SIGNAL_FORECAST_UPDATED,
    TOPIC_FORECAST_PLACE,
    COND_OBSERVED_AT,
    COND_STATION_ID,
    CONDITIONS_STALE_SECONDS,
    SIGNAL_CONDITIONS_UPDATED,
    TOPIC_CONDITIONS_PLACE,
    CONF_PLACES,
    DEFAULT_HOST,
    DEFAULT_PORT,
    DEFAULT_WS_PATH,
    DOMAIN,
    EPISODES_THAT_NOTIFY,
    EVENT_ALERT,
    EVENT_HAZARD,
    EVENT_STORM_CELL,
    HAZARD_BEGIN,
    HAZARD_END,
    MAX_SUBSCRIPTIONS,
    PLACE_ID,
    PLACE_LAT,
    PLACE_LON,
    PLACE_NAME,
    PLACE_SAME,
    PRICING_URL,
    REASON_OVER_LIMIT,
    REASON_PLAN_LAPSED,
    ISSUE_OVER_LIMIT,
    ISSUE_PLAN_LAPSED,
    ISSUE_REVOKED,
    HEARTBEAT_SECONDS,
    RELOGIN_COOLDOWN_SECONDS,
    RELOGIN_RETRY_SECONDS,
    RUNG_OPTIONS,
    SEVERITY_NONE,
    SEVERITY_ORDER,
    SIGNAL_ALERTS_UPDATED,
    SIGNAL_CONNECTION,
    SIGNAL_PLACE_UPDATED,
    SIGNAL_STORMS_UPDATED,
    SIGNAL_TICK,
    SIGNIFICANCE_ORDER,
    STATUS_ONLINE,
    STATUS_REASON,
    STATUS_STALE_SECONDS,
    STATUS_UPDATED_AT,
    STORM_EPISODE,
    STORM_ETA_MIN,
    STORM_EXPIRE_SECONDS,
    STORM_FIELDS,
    STORM_ID,
    STORM_PLACE_ID,
    STORM_PLACE_NAME,
    STORM_RUNG,
    STORM_UPDATED_AT,
    THREAT_NONE,
    TICK_SECONDS,
    TOPIC_ALERT_ROOT,
    TOPIC_PLACES,
    TOPIC_SAME_FMT,
    TOPIC_STATUS,
    TOPIC_STORMS_PLACE,
    TOPIC_USER_PREFIX_FMT,
    TOPIC_USER_WILDCARD_FMT,
)
from .events import event_key_for, event_name_for
from .geo import NWS_POINTS_URL, normalize_same, same_from_county_url

_LOGGER = logging.getLogger(__name__)

# Reconnect backoff: the broker rate-limits new connections, and every fresh
# subscription replays the full retained set, so never hot-loop.
_BACKOFF_INITIAL = 2.0
_BACKOFF_MAX = 300.0
_BACKOFF_RESET_AFTER = 120.0  # connection considered stable after this

# Subscribing replays every live hazard and storm cell as a retained message.
# That burst is current state, not news: without this window every HA restart
# would re-announce every warning in effect. Messages arriving within it update
# entities but fire no event.
_PRIMING_SECONDS = 5.0

_USER_AGENT = "WxAlerts-HA (github.com/wxalerts/WxAlerts-HA)"


def _reason_value(code: Any) -> int | None:
    value = getattr(code, "value", code)
    return value if isinstance(value, int) else None


def is_auth_error(err: BaseException) -> bool:
    """True when a broker error is a credentials problem, not a network one.

    MQTT 5 reason codes 134 and 135 mean bad credentials or not authorised,
    whether in the CONNACK or in a disconnect that kicks a revoked login.
    The 3.1.1 return codes 4 and 5 mean the same only on a refused connect.
    """
    if not isinstance(err, aiomqtt.MqttCodeError):
        return False
    value = _reason_value(err.rc)
    if value in (134, 135):
        return True
    return isinstance(err, MqttConnectError) and value in (4, 5)


def _denied(codes: Any) -> bool:
    """True if a SUBACK refused any topic (MQTT 5 reason codes >= 0x80)."""
    for code in codes or ():
        value = _reason_value(code)
        if value is not None and value >= 0x80:
            return True
    return False


def _parse_time(raw: Any) -> float | None:
    """Epoch seconds from an ISO timestamp or a number; None if unusable."""
    if isinstance(raw, bool) or raw is None:
        return None
    if isinstance(raw, (int, float)):
        return float(raw)
    if isinstance(raw, str):
        parsed = dt_util.parse_datetime(raw)
        if parsed is None:
            return None
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=dt_util.UTC)
        return parsed.timestamp()
    return None


def _as_float(raw: Any) -> float | None:
    if isinstance(raw, bool) or raw is None:
        return None
    try:
        return float(raw)
    except (TypeError, ValueError):
        return None


def _alert_rank(alert: dict[str, Any]) -> tuple[int, int]:
    """Sort key: most dangerous first.

    Severity alone is not enough to order a list a person reads top-down. NWS
    assigns it per product type, so a Tornado Watch and a Severe Thunderstorm
    Warning are both "Severe". Significance breaks the tie the way a
    forecaster would: a warning outranks a watch outranks an advisory.
    """
    severity = alert.get("severity") or ""
    significance = alert.get("significance") or ""
    return (
        SEVERITY_ORDER.index(severity)
        if severity in SEVERITY_ORDER
        else len(SEVERITY_ORDER),
        SIGNIFICANCE_ORDER.index(significance)
        if significance in SIGNIFICANCE_ORDER
        else len(SIGNIFICANCE_ORDER),
    )


def threat_for_rung(rung: Any) -> str:
    """The threat sensor's option for a rung.

    A rung the table does not know maps down to the nearest known rung below
    it, so a new tier on the server reads as its closest neighbour instead of
    an invalid enum state.
    """
    value = _as_float(rung)
    if value is None:
        return THREAT_NONE
    known = [r for r in RUNG_OPTIONS if r <= value]
    if not known:
        return THREAT_NONE
    return RUNG_OPTIONS[max(known)]


# ===========================================================================
# Places
# ===========================================================================
@dataclass(frozen=True)
class Place:
    """One of the person's WxAlerts places."""

    id: str
    name: str
    latitude: float | None = None
    longitude: float | None = None
    same: str | None = None

    def as_dict(self) -> dict[str, Any]:
        """The wire shape, which is also what the entry caches."""
        return {
            PLACE_ID: self.id,
            PLACE_NAME: self.name,
            PLACE_LAT: self.latitude,
            PLACE_LON: self.longitude,
            PLACE_SAME: self.same,
        }

    @property
    def coord_key(self) -> tuple[float, float] | None:
        if self.latitude is None or self.longitude is None:
            return None
        return (round(self.latitude, 4), round(self.longitude, 4))


def parse_places(raw: Any) -> dict[str, Place] | None:
    """Places keyed by id from the ``places`` payload, or None if malformed.

    A malformed list is ignored rather than read as "no places": taking it
    literally would delete every device the person has.
    """
    if not isinstance(raw, list):
        return None
    places: dict[str, Place] = {}
    for item in raw:
        if not isinstance(item, dict) or item.get(PLACE_ID) in (None, ""):
            continue
        place_id = str(item[PLACE_ID])
        places[place_id] = Place(
            id=place_id,
            name=str(item.get(PLACE_NAME) or place_id),
            latitude=_as_float(item.get(PLACE_LAT)),
            longitude=_as_float(item.get(PLACE_LON)),
            same=normalize_same(item.get(PLACE_SAME)),
        )
    return places


def place_device_identifier(entry_id: str, place_id: str) -> tuple[str, str]:
    """Device registry identifier for a place."""
    return (DOMAIN, f"{entry_id}_place_{place_id}")


def entry_device(
    hass: HomeAssistant, entry_id: str, identifier: tuple[str, str]
) -> dr.DeviceEntry | None:
    """The device of this config entry carrying ``identifier``.

    Searched within the entry's own devices rather than with
    ``async_get_device``: identifiers are no longer unique across config
    entries, and that lookup is deprecated (it stops working in 2027.8).
    ``async_entries_for_config_entry`` exists on every supported release, so
    no version shim is needed.
    """
    registry = dr.async_get(hass)
    for device in dr.async_entries_for_config_entry(registry, entry_id):
        if identifier in device.identifiers:
            return device
    return None


def service_device_identifier(entry_id: str) -> tuple[str, str]:
    """Device registry identifier for the account-wide feed device."""
    return (DOMAIN, f"{entry_id}_service")


# ===========================================================================
# Transport
# ===========================================================================
@dataclass
class FeedConfig:
    """Everything FeedClient needs to reach a broker."""

    host: str = DEFAULT_HOST
    port: int = DEFAULT_PORT
    ws_path: str = DEFAULT_WS_PATH
    username: str = ""
    password: str = ""
    client_id: str = ""
    subscriptions: list[tuple[str, int]] = field(default_factory=list)
    # Building an SSL context reads the CA bundle off disk. Hand one in so
    # that never happens on the event loop; FeedClient builds its own in a
    # thread if this is None, so it stays usable outside Home Assistant.
    tls_context: ssl.SSLContext | None = None


def _client_kwargs(config: FeedConfig, tls_context: ssl.SSLContext) -> dict[str, Any]:
    return {
        "hostname": config.host,
        "port": config.port,
        "username": config.username,
        "password": config.password,
        "identifier": config.client_id,
        "protocol": aiomqtt.ProtocolVersion.V5,
        "transport": "websockets",
        "websocket_path": config.ws_path,
        "tls_context": tls_context,
        "keepalive": 60,
        "clean_start": True,
    }


class FeedClient:
    """Owns the MQTT connection and pushes every message to one handler.

    Knows nothing about alerts or storms; swap this out to read from a local
    broker and the rest of the integration is unchanged.
    """

    def __init__(
        self,
        config: FeedConfig,
        on_message: Callable[[str, bytes], Awaitable[None]],
        on_connection: Callable[[bool], None],
        on_auth_failed: Callable[[], None] | None = None,
    ) -> None:
        self._config = config
        self._on_message = on_message
        self._on_connection = on_connection
        self._on_auth_failed = on_auth_failed
        self._task: asyncio.Task | None = None
        self._stopping = False
        # The live client, so subscriptions can follow the places list without
        # tearing the session down. Reconnecting to change one topic would
        # replay every retained hazard and re-prime the event window.
        self._client: aiomqtt.Client | None = None

    def start(self) -> None:
        self._stopping = False
        self._task = asyncio.get_running_loop().create_task(self._run())

    async def set_subscriptions(self, subscriptions: list[tuple[str, int]]) -> None:
        """Move the live session onto a new topic set.

        Subscribes to what is new before unsubscribing from what is gone, so a
        county that stays covered never has a gap. If the session is down this
        only records the new set; the next connect uses it.
        """
        previous = {topic for topic, _ in self._config.subscriptions}
        wanted = {topic for topic, _ in subscriptions}
        self._config.subscriptions = subscriptions

        client = self._client
        if client is None:
            return
        try:
            for topic, qos in subscriptions:
                if topic not in previous:
                    await client.subscribe(topic, qos=qos)
            for topic in previous - wanted:
                await client.unsubscribe(topic)
        except aiomqtt.MqttError as err:
            # The reconnect path re-subscribes from the stored set, so a failure
            # here costs a round trip, not correctness.
            _LOGGER.debug("Live subscription update failed: %s", err)

    async def stop(self) -> None:
        self._stopping = True
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None

    async def _tls_context(self) -> ssl.SSLContext:
        """The TLS context, built off the event loop and reused thereafter."""
        if self._config.tls_context is None:
            loop = asyncio.get_running_loop()
            self._config.tls_context = await loop.run_in_executor(
                None, ssl.create_default_context
            )
        return self._config.tls_context

    async def _run(self) -> None:
        backoff = _BACKOFF_INITIAL
        while not self._stopping:
            connected_at = 0.0
            try:
                tls_context = await self._tls_context()
                async with aiomqtt.Client(
                    **_client_kwargs(self._config, tls_context)
                ) as client:
                    connected_at = time.monotonic()
                    self._client = client
                    self._on_connection(True)
                    for topic, qos in list(self._config.subscriptions):
                        codes = await client.subscribe(topic, qos=qos)
                        if _denied(codes):
                            _LOGGER.warning(
                                "The broker refused the subscription to %s", topic
                            )
                    # Reading the stream is also our liveness check: a held
                    # session with an unread socket does not detect death.
                    async for message in client.messages:
                        payload = message.payload
                        if isinstance(payload, str):
                            payload = payload.encode()
                        await self._on_message(str(message.topic), payload or b"")
            except asyncio.CancelledError:
                raise
            except aiomqtt.MqttError as err:
                if is_auth_error(err):
                    # Retrying a rejected password only gets the client banned.
                    # Stop, and let Home Assistant ask for a new one.
                    _LOGGER.error(
                        "The WxAlerts broker rejected the login (%s); "
                        "re-authentication is needed",
                        err,
                    )
                    self._stopping = True
                    if self._on_auth_failed is not None:
                        self._on_auth_failed()
                else:
                    _LOGGER.warning("MQTT connection lost: %s", err)
            except Exception:  # noqa: BLE001 - never let the loop die silently
                _LOGGER.exception("Unexpected error in feed loop")
            finally:
                self._client = None
                self._on_connection(False)
            if self._stopping:
                return
            if connected_at and time.monotonic() - connected_at > _BACKOFF_RESET_AFTER:
                backoff = _BACKOFF_INITIAL
            _LOGGER.debug("Reconnecting in %.0f s", backoff)
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2, _BACKOFF_MAX)


# ===========================================================================
# Coordinator
# ===========================================================================
class WxAlertsCoordinator:
    """Holds alert, place and storm cell state for one account."""

    def __init__(self, hass: HomeAssistant, entry) -> None:
        self.hass = hass
        self.entry = entry
        self.connected = False

        self.username: str = entry.data.get(CONF_USERNAME, "")
        self._password: str = entry.data.get(CONF_PASSWORD, "")
        # Which topic set the API told this instance to use. V1 unless the
        # registration or a heartbeat said V2 and gave both parts of its names.
        self.v2_account: str | None = None
        self.v2_instance: str | None = None
        if entry.data.get(CONF_TOPICS_VERSION) == TOPICS_V2 and isinstance(
            entry.data.get(CONF_V2_INSTANCE), str
        ):
            # An entry from 1.1.x holds only the integer v2_user_id.
            account = account_segment(
                entry.data.get(CONF_V2_ACCOUNT), entry.data.get(CONF_V2_USER_ID)
            )
            if account is not None:
                self.v2_account = account
                self.v2_instance = entry.data[CONF_V2_INSTANCE]
        self.topics_version = TOPICS_V2 if self.v2_account else TOPICS_V1
        if self.v2:
            self.topic_prefix = TOPIC_V2_USER_PREFIX_FMT.format(
                account=self.v2_account, instance=self.v2_instance
            )
        else:
            self.topic_prefix = TOPIC_USER_PREFIX_FMT.format(username=self.username)
        # What the update listener compares against, so caching the places
        # list in entry data does not reload the entry on every change.
        self.options_snapshot: dict[str, Any] = dict(entry.options)

        self.places: dict[str, Place] = parse_places(entry.data.get(CONF_PLACES)) or {}
        # Places whose entities exist. An empty list from the server empties
        # self.places but leaves the entities, so a place coming back must
        # wake its entities rather than create a second set.
        self._entity_places: set[str] = set(self.places)
        # True once the broker has delivered a places list this run, as
        # opposed to the cached copy from the last run.
        self.places_received = False

        # Alert state, keyed scope -> full topic -> payload. On V1 the scope is
        # the county's SAME code and the ETN is the last topic level, so two
        # simultaneous hazards for one county keep distinct keys and a second
        # tornado warning never clobbers the first. On V2 the scope is the
        # place ("place:<id>") and the key is the alert's own V2 topic.
        self._alerts: dict[str, dict[str, dict[str, Any]]] = {}
        # V2 only. When each alert was last heard from the feed (monotonic),
        # the newest message number per alert, the alerts whose end was heard
        # (so an older API answer cannot bring them back), and a lock and a
        # counter for the load of the alerts in force.
        self._v2_seen: dict[tuple[str, str], float] = {}
        self._v2_seq: dict[str, int] = {}
        self._v2_ended: dict[str, float] = {}
        self._v2_detail: dict[str, dict[str, Any] | None] = {}
        self._v2_load_lock = asyncio.Lock()
        self._v2_loading = 0
        # Topics we have already fired the HA event for (events fire per new
        # hazard, not per update; CON/EXT on the same topic stays quiet).
        self._event_fired: set[str] = set()
        self._priming_until: float = 0.0
        # Which event types are currently in effect per county. Transitions of
        # this set, not of individual alerts, are what a "Tornado Warning
        # begins" trigger means.
        self._active_events: dict[str, set[str]] = {}

        # Latest observation and forecast per place id.
        self._conditions: dict[str, dict[str, Any]] = {}
        self._forecasts: dict[str, dict[str, Any]] = {}
        # Storm cells, keyed place id -> storm id -> payload.
        self._storms: dict[str, dict[str, dict[str, Any]]] = {}
        # When each storm was last heard from, for expiry when updated_at is
        # missing or unparseable.
        self._storm_seen: dict[tuple[str, str], float] = {}
        # The (episode, rung) last announced per storm and place. A retained
        # replay carries the same pair and stays quiet; a real escalation
        # carries a new rung and fires.
        self._storm_announced: dict[tuple[str, str], tuple[Any, Any]] = {}

        # Feed heartbeat from the status topic.
        self._status_online: bool | None = None
        self._status_at: float | None = None
        self._status_received_at: float | None = None

        # SAME codes looked up from api.weather.gov for places that arrived
        # without one, keyed by rounded coordinates.
        self._resolved_same: dict[tuple[float, float], str] = {}
        self._same_attempted: set[tuple[float, float]] = set()

        self._place_listeners: list[Callable[[list[Place]], None]] = []
        self._client: FeedClient | None = None
        self._unsub_tick: Callable[[], None] | None = None
        self._unsub_heartbeat: Callable[[], None] | None = None
        # Set when the account reports this instance inactive.
        self.deactivated_reason: str | None = None
        self._standing_task: asyncio.Task | None = None
        self._empty_places_pending = False

    # ===========================================================================
    # Lifecycle
    # ===========================================================================
    @property
    def same_codes(self) -> list[str]:
        seen: list[str] = []
        for place in self.places.values():
            if place.same and place.same not in seen:
                seen.append(place.same)
        return seen

    @property
    def v2(self) -> bool:
        """Whether this entry reads the MQTT V2 topics."""
        return self.topics_version == TOPICS_V2

    def place(self, place_id: str) -> Place | None:
        return self.places.get(place_id)

    def scope_for(self, place: Place | None) -> str | None:
        """What a place's alerts are filed under: its place on V2 (every place
        has alerts, with or without a county), its county on V1 (None without
        one, because no county feed is behind the place)."""
        if place is None:
            return None
        return place_scope(place.id) if self.v2 else place.same

    @property
    def alert_scopes(self) -> list[str]:
        """Every scope with a feed behind it."""
        if self.v2:
            return [place_scope(place_id) for place_id in self.places]
        return self.same_codes

    def places_for_scope(self, scope: str) -> list[Place]:
        if self.v2:
            return [p for p in self.places.values() if place_scope(p.id) == scope]
        return self.places_for_same(scope)

    @callback
    def add_place_listener(
        self, listener: Callable[[list[Place]], None]
    ) -> Callable[[], None]:
        """Be told about places that appear after setup."""
        self._place_listeners.append(listener)

        def _remove() -> None:
            if listener in self._place_listeners:
                self._place_listeners.remove(listener)

        return _remove

    def _build_subscriptions(self) -> list[tuple[str, int]]:
        if self.v2:
            # Two subscriptions however many places there are: the account's
            # alerts (already filtered to its places) and this instance's own
            # topics. No county limit applies.
            return [
                (TOPIC_V2_ALERT_FMT.format(account=self.v2_account), 1),
                (
                    TOPIC_V2_USER_WILDCARD_FMT.format(
                        account=self.v2_account, instance=self.v2_instance
                    ),
                    1,
                ),
            ]
        subs: list[tuple[str, int]] = [
            (TOPIC_USER_WILDCARD_FMT.format(username=self.username), 1)
        ]
        for code in self.same_codes:
            subs.append((TOPIC_SAME_FMT.format(same=code), 1))
        if len(subs) > MAX_SUBSCRIPTIONS:
            # The broker caps subscriptions per client at 20. Keep the account
            # topics, trim counties, and say so instead of failing silently.
            _LOGGER.warning(
                "Your places span %d counties but the broker allows %d "
                "subscriptions; alerts for the last %d counties are not "
                "monitored",
                len(subs) - 1,
                MAX_SUBSCRIPTIONS,
                len(subs) - MAX_SUBSCRIPTIONS,
            )
            subs = subs[:MAX_SUBSCRIPTIONS]
        return subs

    async def async_start(self) -> None:
        self._unsub_tick = async_track_time_interval(
            self.hass, self._tick, timedelta(seconds=TICK_SECONDS)
        )
        instance_id = await async_get_instance_id(self.hass)
        config = FeedConfig(
            username=self.username,
            password=self._password,
            client_id=f"wxha-{instance_id[:12]}-{self.entry.entry_id[:8]}",
            subscriptions=self._build_subscriptions(),
            # Home Assistant pre-warms this at import, so it costs nothing
            # here and never touches the disk from the event loop.
            tls_context=get_default_context(),
        )
        self._client = FeedClient(
            config,
            self._handle_message,
            self._handle_connection,
            self._handle_auth_failed,
        )
        self._client.start()
        if not self.v2:
            self._schedule_same_lookups()
        self._unsub_heartbeat = async_track_time_interval(
            self.hass, self._async_heartbeat, timedelta(seconds=HEARTBEAT_SECONDS)
        )
        self.entry.async_create_background_task(
            self.hass, self._async_heartbeat(), "wxalerts_heartbeat"
        )

    async def async_stop(self) -> None:
        if self._unsub_heartbeat:
            self._unsub_heartbeat()
            self._unsub_heartbeat = None
        if self._unsub_tick:
            self._unsub_tick()
            self._unsub_tick = None
        if self._client:
            await self._client.stop()
            self._client = None

    @property
    def subscriptions(self) -> list[tuple[str, int]]:
        """What the feed is subscribed to, for diagnostics."""
        return self._build_subscriptions()

    # ===========================================================================
    # Connection
    # ===========================================================================
    @callback
    def _handle_connection(self, connected: bool) -> None:
        self.connected = connected
        if connected:
            # A fresh subscription replays the retained set; hold events off
            # until it has landed.
            self._priming_until = time.monotonic() + _PRIMING_SECONDS
            if self.v2:
                # V2 alerts are not retained, so nothing replays: read the
                # alerts in force from the API, now and after every reconnect,
                # and let the feed carry the changes from here.
                self._schedule_v2_load(list(self.places.values()))
        async_dispatcher_send(
            self.hass, f"{SIGNAL_CONNECTION}_{self.entry.entry_id}", connected
        )

    @callback
    def _handle_auth_failed(self) -> None:
        """The broker rejected the login: get a new one, or ask to sign in.

        A password rotated or revoked on the website, or one replaced by a
        re-registration elsewhere, is recovered by registering this instance
        again with the stored token. Only when that fails does Home Assistant
        ask the person to sign in again.
        """
        self.entry.async_create_background_task(
            self.hass, self._async_recover_login(), "wxalerts_relogin"
        )

    async def _async_recover_login(self) -> None:
        # Imported here: api imports the HA OAuth helpers, which the
        # transport tests have no need to load.
        from .api import (
            ApiAuthError,
            ApiUnavailable,
            InstanceDeactivated,
            InstanceLimit,
            SupporterRequired,
            async_refresh_login,
        )

        last = self.hass.data.setdefault(DOMAIN, {}).get(self.entry.entry_id, 0.0)
        if time.time() - last < RELOGIN_COOLDOWN_SECONDS:
            # A login fetched minutes ago was rejected too. Looping on
            # re-registration would only rotate passwords; ask instead.
            self.entry.async_start_reauth(self.hass)
            return
        try:
            await async_refresh_login(self.hass, self.entry)
        except InstanceDeactivated as err:
            self._handle_deactivated(err.reason)
            return
        except ApiUnavailable as err:
            _LOGGER.warning(
                "Could not reach wxalerts.org to renew the broker login (%s); "
                "retrying in %d s",
                err,
                RELOGIN_RETRY_SECONDS,
            )
            self.entry.async_on_unload(
                async_call_later(
                    self.hass, RELOGIN_RETRY_SECONDS, self._retry_recover
                )
            )
            return
        except (ApiAuthError, SupporterRequired, InstanceLimit) as err:
            _LOGGER.warning("WxAlerts needs you to sign in again: %s", err)
            self.entry.async_start_reauth(self.hass)
            return
        self.hass.data[DOMAIN][self.entry.entry_id] = time.time()
        _LOGGER.info("Renewed the WxAlerts broker login; reconnecting")
        self.hass.config_entries.async_schedule_reload(self.entry.entry_id)

    @callback
    def _handle_deactivated(self, reason: str) -> None:
        """The account says this instance is off. Never re-register over it.

        A revoke is the person's decision, so it is reported and the sign-in
        is offered, but nothing happens until they act. Over the plan's limit
        or a lapsed plan is reported with the way to upgrade; the heartbeat
        notices when the instance is active again.
        """
        self.deactivated_reason = reason
        self._empty_places_pending = False
        # Devices stay; every entity reads unavailable until this changes.
        self._refresh_entities()
        if reason in (REASON_OVER_LIMIT, REASON_PLAN_LAPSED):
            issue = ISSUE_OVER_LIMIT if reason == REASON_OVER_LIMIT else ISSUE_PLAN_LAPSED
            _LOGGER.warning(
                "This Home Assistant is outside your WxAlerts plan (%s)", reason
            )
            ir.async_create_issue(
                self.hass,
                DOMAIN,
                issue,
                is_fixable=False,
                severity=ir.IssueSeverity.ERROR,
                translation_key=issue,
                translation_placeholders={"pricing_url": PRICING_URL},
                learn_more_url=PRICING_URL,
            )
            return
        _LOGGER.warning("This Home Assistant was removed from your WxAlerts account")
        ir.async_create_issue(
            self.hass,
            DOMAIN,
            ISSUE_REVOKED,
            is_fixable=False,
            severity=ir.IssueSeverity.ERROR,
            translation_key=ISSUE_REVOKED,
        )
        self.entry.async_start_reauth(self.hass)

    @callback
    def async_check_standing(self) -> None:
        """Run the heartbeat now, once at a time."""
        if self._standing_task is not None and not self._standing_task.done():
            return
        self._standing_task = self.entry.async_create_background_task(
            self.hass, self._async_heartbeat(), "wxalerts_standing"
        )

    def _refresh_entities(self) -> None:
        async_dispatcher_send(
            self.hass, f"{SIGNAL_CONNECTION}_{self.entry.entry_id}", self.connected
        )

    async def _async_heartbeat(self, _now: Any = None) -> None:
        """Tell the account this instance is alive, and read its standing.

        Runs at setup and every few hours. It is the website's only "last
        seen", and the way a revoke or a plan change reaches Home Assistant
        when the broker has not said anything yet.
        """
        from .api import ApiError, InstanceDeactivated, async_send_heartbeat

        try:
            standing = await async_send_heartbeat(self.hass, self.entry)
        except InstanceDeactivated as err:
            self._handle_deactivated(err.reason)
            return
        except ApiError as err:
            _LOGGER.debug("WxAlerts heartbeat failed: %s", err)
            return
        if self._follow_topics_version(standing):
            return
        for issue in (ISSUE_REVOKED, ISSUE_OVER_LIMIT, ISSUE_PLAN_LAPSED):
            ir.async_delete_issue(self.hass, DOMAIN, issue)
        if self._empty_places_pending:
            # Active, so the person really has no places now. Entities go
            # unavailable; the devices stay until a non-empty list arrives
            # without them, or the person deletes them.
            self._empty_places_pending = False
            self.places = {}
            self._refresh_entities()
        if self.deactivated_reason is not None:
            # Active again (upgraded, or a slot freed): fetch a login.
            self.deactivated_reason = None
            self._refresh_entities()
            if not self.connected:
                self._handle_auth_failed()

    def _follow_topics_version(self, standing: dict[str, Any]) -> bool:
        """Move onto the topic set the API now advertises. True if the entry
        is reloading for it.

        The heartbeat is how an instance already signed in learns that V2 is
        on (or went off again): the registration only runs when the login is
        renewed. An API that does not know V2 sends no ``topics_version``,
        which reads as V1, so rolling the API back moves the instance back.
        One reload, and only on a change.
        """
        from .api import topics_data

        advertised = topics_data(standing)
        current = {
            CONF_TOPICS_VERSION: self.topics_version,
            CONF_V2_ACCOUNT: self.v2_account,
            CONF_V2_INSTANCE: self.v2_instance,
        }
        if advertised == current:
            return False
        _LOGGER.info(
            "The WxAlerts API now uses topics version %s; reconnecting",
            advertised[CONF_TOPICS_VERSION],
        )
        self.hass.config_entries.async_update_entry(
            self.entry, data={**self.entry.data, **advertised}
        )
        self.hass.config_entries.async_schedule_reload(self.entry.entry_id)
        return True

    @callback
    def _retry_recover(self, _now: Any) -> None:
        self._handle_auth_failed()

    @callback
    def _tick(self, _now: Any = None) -> None:
        """Re-evaluate time-based state with no messages arriving.

        Feed age, the ETA countdown and staleness all move with the clock, so
        without this they would freeze at whatever the last message said.
        """
        self._expire_storms()
        if self.v2:
            self._expire_v2_alerts()
        async_dispatcher_send(self.hass, f"{SIGNAL_TICK}_{self.entry.entry_id}")

    # ===========================================================================
    # Message routing
    # ===========================================================================
    async def _handle_message(self, topic: str, payload: bytes) -> None:
        if self.v2 and topic.startswith(
            TOPIC_V2_ALERT_ROOT_FMT.format(account=self.v2_account)
        ):
            self._handle_v2_alert(topic, payload)
            return
        if not self.v2 and topic.startswith(TOPIC_ALERT_ROOT):
            parts = topic.split("/")
            if len(parts) >= 6:
                self._handle_alert(topic, parts[4], payload)
            return
        if not topic.startswith(self.topic_prefix):
            return
        rest = topic[len(self.topic_prefix):]
        if rest == TOPIC_PLACES:
            self._handle_places(payload)
        elif rest == TOPIC_STATUS:
            self._handle_status(payload)
        elif rest.startswith(TOPIC_FORECAST_PLACE + "/"):
            place_id = rest[len(TOPIC_FORECAST_PLACE) + 1:]
            if place_id and "/" not in place_id:
                self._handle_forecast(place_id, payload)
        elif rest.startswith(TOPIC_CONDITIONS_PLACE + "/"):
            place_id = rest[len(TOPIC_CONDITIONS_PLACE) + 1:]
            if place_id and "/" not in place_id:
                self._handle_conditions(place_id, payload)
        elif rest.startswith(TOPIC_STORMS_PLACE + "/"):
            tail = rest[len(TOPIC_STORMS_PLACE) + 1:].split("/")
            if len(tail) == 2 and all(tail):
                self._handle_storm(tail[0], tail[1], payload)

    # ===========================================================================
    # Places
    # ===========================================================================
    def _handle_places(self, payload: bytes) -> None:
        if not payload:
            # A cleared retained message says nothing about the places
            # themselves; keep what we have.
            return
        try:
            decoded = json.loads(payload)
        except ValueError:
            _LOGGER.warning("Undecodable places payload")
            return
        places = parse_places(decoded)
        if places is None:
            _LOGGER.warning("Places payload is not a list; ignoring it")
            return
        self.places_received = True
        if not places:
            # The server publishes [] when it revokes or deactivates this
            # instance, minutes before the session is cut. Taken literally it
            # would delete every device with no explanation. Ask the account
            # what happened first; devices only ever go when a non-empty list
            # arrives without them.
            _LOGGER.info("Empty places list; checking this instance's standing")
            self._empty_places_pending = True
            self.async_check_standing()
            return
        self._empty_places_pending = False
        self._apply_places(places)

    def _with_resolved_same(self, place: Place) -> Place:
        if place.same or place.coord_key is None:
            return place
        resolved = self._resolved_same.get(place.coord_key)
        if resolved is None:
            return place
        return Place(place.id, place.name, place.latitude, place.longitude, resolved)

    @callback
    def _apply_places(self, incoming: dict[str, Place]) -> None:
        new = {pid: self._with_resolved_same(p) for pid, p in incoming.items()}
        old = self.places
        old_same = set(self.same_codes)

        added = [place for pid, place in new.items() if pid not in self._entity_places]
        returned = [
            place for pid, place in new.items()
            if pid not in old and pid in self._entity_places
        ]
        removed = [pid for pid in old if pid not in new]
        changed = [
            place for pid, place in new.items() if pid in old and old[pid] != place
        ] + returned
        self.places = new

        device_registry = dr.async_get(self.hass)
        entry_id = self.entry.entry_id
        for place_id in removed:
            self._forget_place_storms(place_id)
            self._conditions.pop(place_id, None)
            self._forecasts.pop(place_id, None)
            if self.v2:
                self._forget_v2_scope(place_scope(place_id))
        if new:
            self._remove_stale_place_devices(set(new))
        for place in changed:
            if place.id in old and old[place.id].name != place.name:
                device = entry_device(
                    self.hass, entry_id, place_device_identifier(entry_id, place.id)
                )
                if device is not None:
                    device_registry.async_update_device(
                        device.id, name=f"WxAlerts {place.name}"
                    )
            async_dispatcher_send(
                self.hass, f"{SIGNAL_PLACE_UPDATED}_{entry_id}_{place.id}"
            )
        if added:
            self._entity_places.update(place.id for place in added)
            for listener in list(self._place_listeners):
                listener(added)

        new_same = set() if self.v2 else set(self.same_codes)
        old_same = set() if self.v2 else old_same
        for same in old_same - new_same:
            # No place is in this county any more and its tree is about to be
            # unsubscribed, so no tombstone will ever arrive for what it holds.
            if self._alerts.pop(same, None):
                self._event_fired = {
                    topic
                    for topic in self._event_fired
                    if not topic.startswith(f"{TOPIC_ALERT_ROOT}{same}/")
                }
                self._dispatch_alerts(same)
        if new_same != old_same and self._client is not None:
            self.hass.async_create_task(
                self._client.set_subscriptions(self._build_subscriptions())
            )

        cached = [place.as_dict() for place in new.values()]
        if cached != self.entry.data.get(CONF_PLACES):
            self.hass.config_entries.async_update_entry(
                self.entry, data={**self.entry.data, CONF_PLACES: cached}
            )

        if self.v2:
            # A new place, or one that moved, has alerts the feed will not
            # replay: read them from the API.
            moved = [
                place for place in changed
                if place.id in old and old[place.id].coord_key != place.coord_key
            ]
            fresh = [*added, *moved]
            if fresh and self.connected:
                self._schedule_v2_load(fresh)
        else:
            self._schedule_same_lookups()

    def _remove_stale_place_devices(self, keep: set[str]) -> None:
        """Remove place devices this entry owns whose place is not in ``keep``.

        Scans the registry rather than diffing against the previous list, so
        a device left over from an empty list or an earlier run is caught as
        well. Only called with a non-empty list.
        """
        device_registry = dr.async_get(self.hass)
        entry_id = self.entry.entry_id
        wanted = {place_device_identifier(entry_id, place_id) for place_id in keep}
        prefix = f"{entry_id}_place_"
        for device in dr.async_entries_for_config_entry(device_registry, entry_id):
            ours = {
                ident
                for ident in device.identifiers
                if ident[0] == DOMAIN and ident[1].startswith(prefix)
            }
            if ours and not ours & wanted:
                device_registry.async_remove_device(device.id)
                self._entity_places -= {
                    ident[1][len(prefix):] for ident in ours
                }

    def _schedule_same_lookups(self) -> None:
        for place in self.places.values():
            key = place.coord_key
            if place.same or key is None or key in self._same_attempted:
                continue
            self._same_attempted.add(key)
            self.hass.async_create_task(self._async_resolve_same(place))

    async def _async_resolve_same(self, place: Place) -> None:
        """Look up a county for a place that arrived without one.

        Without a SAME code a place gets storm cells but no NWS alerts, so one
        request to api.weather.gov is worth making. Failing it costs the alerts
        for that place, never the setup.
        """
        session = async_get_clientsession(self.hass)
        url = NWS_POINTS_URL.format(
            lat=round(place.latitude, 4), lon=round(place.longitude, 4)
        )
        try:
            async with session.get(
                url,
                headers={"User-Agent": _USER_AGENT, "Accept": "application/geo+json"},
                timeout=aiohttp.ClientTimeout(total=15),
            ) as response:
                if response.status != 200:
                    _LOGGER.info(
                        "No county for place %s (api.weather.gov HTTP %s); it "
                        "gets storm cells but no NWS alerts",
                        place.name,
                        response.status,
                    )
                    return
                body = await response.json()
        except (aiohttp.ClientError, TimeoutError, ValueError) as err:
            _LOGGER.info("Could not look up a county for place %s: %s", place.name, err)
            return
        county_url = (body.get("properties") or {}).get("county")
        same = same_from_county_url(county_url) if county_url else None
        if not same or place.coord_key is None:
            return
        self._resolved_same[place.coord_key] = same
        current = self.places.get(place.id)
        if current is not None and not current.same:
            self._apply_places(dict(self.places))

    # ===========================================================================
    # Status heartbeat
    # ===========================================================================
    def _handle_status(self, payload: bytes) -> None:
        now = time.time()
        if not payload:
            self._status_online = None
            self._status_at = None
            self._status_received_at = None
        else:
            try:
                status = json.loads(payload)
            except ValueError:
                _LOGGER.warning("Undecodable status payload")
                return
            if not isinstance(status, dict):
                return
            self._status_online = status.get(STATUS_ONLINE) is not False
            if not self._status_online and status.get(STATUS_REASON):
                # Sent right before the server cuts a revoked or deactivated
                # session: find out now, not at the next heartbeat.
                self.async_check_standing()
            # The heartbeat is retained, so its own timestamp is what tells a
            # live feed from a frozen message left by a server that died. A
            # clock running ahead of ours is clamped to now, never negative.
            written = _parse_time(status.get(STATUS_UPDATED_AT))
            self._status_at = min(written, now) if written is not None else now
            self._status_received_at = now
        async_dispatcher_send(self.hass, f"{SIGNAL_TICK}_{self.entry.entry_id}")

    @property
    def feed_age(self) -> float | None:
        """Seconds since the server's heartbeat was written; None if unheard."""
        if self._status_at is None:
            return None
        return max(0.0, time.time() - self._status_at)

    @property
    def feed_online(self) -> bool | None:
        return self._status_online

    @property
    def storms_available(self) -> bool:
        """Whether a storm cell reading can be trusted.

        A stale or offline feed reports unavailable rather than "no storm".
        A confident "off" during an outage looks exactly like calm weather.
        """
        if not self.connected or self.deactivated_reason is not None:
            return False
        if self._status_online is False:
            return False
        age = self.feed_age
        if age is None:
            # No heartbeat heard yet: trust the connection.
            return True
        return age <= STATUS_STALE_SECONDS

    # ===========================================================================
    # Current conditions
    # ===========================================================================

    def _handle_conditions(self, place_id: str, payload: bytes) -> None:
        if not payload:
            self._conditions.pop(place_id, None)
        else:
            try:
                observation = json.loads(payload)
            except ValueError:
                _LOGGER.warning("Undecodable conditions payload for place %s", place_id)
                return
            if not isinstance(observation, dict):
                return
            self._conditions[place_id] = observation
        async_dispatcher_send(
            self.hass, f"{SIGNAL_CONDITIONS_UPDATED}_{self.entry.entry_id}_{place_id}"
        )

    def _handle_forecast(self, place_id: str, payload: bytes) -> None:
        if not payload:
            self._forecasts.pop(place_id, None)
        else:
            try:
                forecast = json.loads(payload)
            except ValueError:
                _LOGGER.warning("Undecodable forecast payload for place %s", place_id)
                return
            if not isinstance(forecast, dict):
                return
            self._forecasts[place_id] = forecast
        async_dispatcher_send(
            self.hass, f"{SIGNAL_FORECAST_UPDATED}_{self.entry.entry_id}_{place_id}"
        )

    def forecast_for(self, place_id: str) -> dict[str, Any] | None:
        """The place's forecast, or None if missing or issued too long ago."""
        forecast = self._forecasts.get(place_id)
        if not forecast:
            return None
        issued = _parse_time(forecast.get(FC_ISSUED_AT))
        if issued is not None and time.time() - issued > FORECAST_STALE_SECONDS:
            return None
        return forecast

    def conditions_for(self, place_id: str) -> dict[str, Any] | None:
        """The place's latest observation, or None if missing or stale.

        Two hours is the cut-off: an old reading presented as current is
        worse than an honest unavailable.
        """
        observation = self._conditions.get(place_id)
        if not observation:
            return None
        observed = _parse_time(observation.get(COND_OBSERVED_AT))
        if observed is None or time.time() - observed > CONDITIONS_STALE_SECONDS:
            return None
        return observation

    # ===========================================================================
    # Storm cells
    # ===========================================================================
    def _forget_place_storms(self, place_id: str) -> None:
        for storm_id in list(self._storms.pop(place_id, {})):
            self._storm_seen.pop((place_id, storm_id), None)
            self._storm_announced.pop((place_id, storm_id), None)

    def _dispatch_storms(self, place_id: str) -> None:
        async_dispatcher_send(
            self.hass, f"{SIGNAL_STORMS_UPDATED}_{self.entry.entry_id}_{place_id}"
        )

    def _handle_storm(self, place_id: str, storm_id: str, payload: bytes) -> None:
        storms = self._storms.setdefault(place_id, {})
        key = (place_id, storm_id)

        if not payload:
            # Cleared: the cell no longer threatens this place.
            self._storm_announced.pop(key, None)
            self._storm_seen.pop(key, None)
            if storms.pop(storm_id, None) is not None:
                self._dispatch_storms(place_id)
            return

        try:
            storm = json.loads(payload)
        except ValueError:
            _LOGGER.warning("Undecodable storm cell payload for place %s", place_id)
            return
        if not isinstance(storm, dict):
            return

        now = time.time()
        updated = _parse_time(storm.get(STORM_UPDATED_AT))
        if updated is not None and now - updated > STORM_EXPIRE_SECONDS:
            # A retained message the server never cleared. Reporting it would
            # announce a storm that passed long ago.
            _LOGGER.debug("Ignoring stale storm cell %s for %s", storm_id, place_id)
            if storms.pop(storm_id, None) is not None:
                self._dispatch_storms(place_id)
            return

        storm = {**storm, STORM_ID: storm.get(STORM_ID) or storm_id}
        storms[storm_id] = storm
        self._storm_seen[key] = now
        self._dispatch_storms(place_id)

        episode = storm.get(STORM_EPISODE)
        if episode not in EPISODES_THAT_NOTIFY:
            return
        signature = (episode, storm.get(STORM_RUNG))
        if self._storm_announced.get(key) == signature:
            return
        self._storm_announced[key] = signature
        if time.monotonic() < self._priming_until:
            _LOGGER.debug("Retained storm cell %s; not firing an event", storm_id)
            return
        place = self.places.get(place_id)
        data = {name: storm.get(name) for name in STORM_FIELDS}
        data[STORM_PLACE_ID] = place_id
        data[STORM_PLACE_NAME] = storm.get(STORM_PLACE_NAME) or (
            place.name if place else None
        )
        data[STORM_ETA_MIN] = self.storm_eta(storm)
        data["threat"] = threat_for_rung(storm.get(STORM_RUNG))
        self.hass.bus.async_fire(EVENT_STORM_CELL, data)

    def _storm_reference_time(self, place_id: str, storm: dict[str, Any]) -> float:
        updated = _parse_time(storm.get(STORM_UPDATED_AT))
        if updated is not None:
            return min(updated, time.time())
        return self._storm_seen.get((place_id, str(storm.get(STORM_ID))), time.time())

    def _expire_storms(self) -> None:
        now = time.time()
        for place_id, storms in list(self._storms.items()):
            stale = [
                storm_id
                for storm_id, storm in storms.items()
                if now - self._storm_reference_time(place_id, storm)
                > STORM_EXPIRE_SECONDS
            ]
            for storm_id in stale:
                _LOGGER.debug("Storm cell %s for %s expired", storm_id, place_id)
                storms.pop(storm_id, None)
                self._storm_seen.pop((place_id, storm_id), None)
                self._storm_announced.pop((place_id, storm_id), None)
            if stale:
                self._dispatch_storms(place_id)

    def storm_eta(self, storm: dict[str, Any] | None) -> float | None:
        """Minutes until arrival, counted down from when the server wrote it.

        The server publishes on its own cadence; between messages the arrival
        keeps getting closer, and a sensor that held the published number would
        be wrong by however long it has been since.
        """
        if not storm:
            return None
        eta = _as_float(storm.get(STORM_ETA_MIN))
        if eta is None:
            return None
        place_id = str(storm.get(STORM_PLACE_ID) or "")
        elapsed = (time.time() - self._storm_reference_time(place_id, storm)) / 60.0
        return round(max(0.0, eta - max(0.0, elapsed)), 1)

    def storms_for(self, place_id: str) -> list[dict[str, Any]]:
        """Storm cells threatening a place, most threatening first.

        Highest rung first, then soonest arrival: a tornado rung twenty minutes
        out matters more than a thunderstorm rung five minutes out.
        """
        storms = list(self._storms.get(place_id, {}).values())

        def _key(storm: dict[str, Any]) -> tuple[float, float]:
            rung = _as_float(storm.get(STORM_RUNG)) or 0.0
            eta = _as_float(storm.get(STORM_ETA_MIN))
            return (-rung, eta if eta is not None else float("inf"))

        storms.sort(key=_key)
        return storms

    def primary_storm(self, place_id: str) -> dict[str, Any] | None:
        storms = self.storms_for(place_id)
        return storms[0] if storms else None

    # ===========================================================================
    # Alerts
    # ===========================================================================
    def places_for_same(self, same: str) -> list[Place]:
        return [place for place in self.places.values() if place.same == same]

    def _handle_alert(self, topic: str, same: str, payload: bytes) -> None:
        county = self._alerts.setdefault(same, {})

        if not payload:
            # Tombstone: a zero-length retained message means this hazard is
            # over. Miss this and every warning ever seen stays on forever.
            if county.pop(topic, None) is not None:
                self._event_fired.discard(topic)
                self._dispatch_alerts(same)
            return

        try:
            alert = json.loads(payload)
        except ValueError:
            _LOGGER.warning("Undecodable alert payload on %s", topic)
            return
        if not isinstance(alert, dict):
            return

        is_new = topic not in county
        county[topic] = alert
        self._dispatch_alerts(same)

        # An HA event per *new* hazard preserves the distinction between "a
        # second tornado warning" and "the same one updated", which state
        # changes cannot. Hazards already in effect when we connected are
        # recorded as seen but announced to nobody.
        if is_new and topic not in self._event_fired:
            self._event_fired.add(topic)
            if time.monotonic() < self._priming_until:
                _LOGGER.debug("Retained hazard on %s; not firing an event", topic)
                return
            for place in self.places_for_same(same):
                self._fire_alert_event(place, same, topic, alert)

    def _fire_alert_event(
        self, place: Place, same: str | None, topic: str, alert: dict[str, Any]
    ) -> None:
        self.hass.bus.async_fire(
            EVENT_ALERT,
            {
                "place_id": place.id,
                "place_name": place.name,
                "same": same,
                "topic": topic,
                "id": alert.get("id"),
                "vtec": alert.get("vtec"),
                "event": alert.get("event"),
                "event_type": event_key_for(alert),
                "severity": alert.get("severity"),
                "urgency": alert.get("urgency"),
                "certainty": alert.get("certainty"),
                "headline": alert.get("headline"),
                "instruction": alert.get("instruction"),
                "onset": alert.get("onset"),
                "ends": alert.get("ends"),
                "action": alert.get("action"),
            },
        )

    def _dispatch_alerts(self, same: str) -> None:
        async_dispatcher_send(
            self.hass, f"{SIGNAL_ALERTS_UPDATED}_{self.entry.entry_id}", same
        )
        self._fire_hazard_transitions(same)

    def _fire_hazard_transitions(self, same: str) -> None:
        """Announce event types that just started or stopped being in effect.

        Entities are written first, by the dispatcher call above, so an
        automation woken by one of these events reads current entity state.

        A begin during the retained-replay window is suppressed for the same
        reason EVENT_ALERT suppresses one. Ends are never suppressed: the set
        starts empty on a restart and grows, so priming cannot produce a
        spurious end, and a real expiry landing in those seconds is worth
        delivering.
        """
        previous = self._active_events.get(same, set())
        current = {event_key_for(alert) for alert in self.alerts_for(same)}
        if current == previous:
            return
        self._active_events[same] = current

        priming = time.monotonic() < self._priming_until or self._v2_loading > 0
        for key in current - previous:
            if priming:
                _LOGGER.debug("Retained hazard %s on %s; not firing", key, same)
                continue
            self._fire_hazard(same, key, HAZARD_BEGIN)
        for key in previous - current:
            self._fire_hazard(same, key, HAZARD_END)

    def _fire_hazard(self, same: str, key: str, action: str) -> None:
        # On an end there is no alert left to describe, so the payload carries
        # what the transition is about and nothing only a live product has.
        alert = next(
            (alert for alert in self.alerts_for(same) if event_key_for(alert) == key),
            None,
        )
        for place in self.places_for_scope(same):
            self.hass.bus.async_fire(
                EVENT_HAZARD,
                {
                    "place_id": place.id,
                    "place_name": place.name,
                    "same": place.same,
                    "event_type": key,
                    "event": event_name_for(alert) if alert else key,
                    "action": action,
                    "severity": alert.get("severity") if alert else None,
                    "headline": alert.get("headline") if alert else None,
                    "ends": alert.get("ends") if alert else None,
                    "vtec": alert.get("vtec") if alert else None,
                },
            )


    # ===========================================================================
    # MQTT V2 alerts
    # ===========================================================================
    def _places_named(self, labels: list[str]) -> list[Place]:
        """The places a V2 message names. It carries labels, not ids, so a
        label two places share names both."""
        wanted = set(labels)
        return [place for place in self.places.values() if place.name in wanted]

    def _forget_v2_scope(self, scope: str) -> None:
        """A place left the account: drop its alerts."""
        county = self._alerts.pop(scope, None)
        for key in list(county or {}):
            self._event_fired.discard(f"{scope}|{key}")
            self._v2_seen.pop((scope, key), None)
        if county:
            self._dispatch_alerts(scope)

    def _v2_remove(self, key: str, scopes: set[str]) -> None:
        for scope in scopes:
            county = self._alerts.get(scope)
            if county is not None and county.pop(key, None) is not None:
                self._event_fired.discard(f"{scope}|{key}")
                self._v2_seen.pop((scope, key), None)
                self._dispatch_alerts(scope)

    def _handle_v2_alert(self, topic: str, payload: bytes) -> None:
        """One message on ``V2/<user id>/NWS/<office>/<short id>``.

        Not retained, so there is no tombstone: the end of an alert is a
        message with ``status`` cancelled or expired. A cancellation names the
        places it releases, and the alert stays on any other place that holds
        it. An active message sets the alert's places exactly: a place the
        alert no longer covers loses it. The numeric id and instruction the
        message leaves out come from the API before an alert is first shown.
        """
        if not payload:
            return
        try:
            decoded = json.loads(payload)
        except ValueError:
            _LOGGER.warning("Undecodable alert payload on %s", topic)
            return
        alert = parse_message(decoded)
        if alert is None:
            _LOGGER.debug("Ignoring a malformed alert message on %s", topic)
            return
        short_id = alert["short_id"]
        seq = self._v2_seq[short_id] = self._v2_seq.get(short_id, 0) + 1
        targets = self._places_named(alert["places"])
        if alert["status"] != V2_ALERT_STATUS_ACTIVE:
            self._v2_ended[short_id] = time.monotonic()
            if alert["places"]:
                scopes = {place_scope(place.id) for place in targets}
            else:
                # Nothing is named: the alert is over as a whole.
                scopes = {s for s, county in self._alerts.items() if topic in county}
            self._v2_remove(topic, scopes)
            return
        self._v2_ended.pop(short_id, None)
        self.entry.async_create_background_task(
            self.hass,
            self._async_apply_v2_alert(topic, alert, targets, seq),
            f"wxalerts_alert_{short_id}",
        )

    async def _async_alert_detail(self, short_id: str, refresh: bool) -> dict[str, Any] | None:
        """The API's copy of an alert, or None. Cached per alert; a message
        that changes the alert asks for a fresh one."""
        from .api import ApiError, async_alert_page

        if not refresh and short_id in self._v2_detail:
            return self._v2_detail[short_id]
        try:
            page = await async_alert_page(self.hass, short_id)
        except ApiError as err:
            _LOGGER.debug("Could not read alert %s from the API: %s", short_id, err)
            return self._v2_detail.get(short_id)
        self._v2_detail[short_id] = page
        return page

    async def _async_apply_v2_alert(
        self, topic: str, alert: dict[str, Any], targets: list[Place], seq: int
    ) -> None:
        detail = await self._async_alert_detail(alert["short_id"], refresh=True)
        if self._v2_seq.get(alert["short_id"]) != seq:
            # A newer message (or the end of this alert) arrived meanwhile.
            return
        self._store_v2_alert(topic, merge_detail(alert, detail), targets)

    def _store_v2_alert(self, key: str, alert: dict[str, Any], targets: list[Place]) -> None:
        """File an active alert under each of its places, and take it off the
        places that held it and no longer do. Fires ``wxalerts_alert`` for a
        place that did not have it, once, outside the priming window."""
        wanted = {place_scope(place.id) for place in targets}
        self._v2_remove(
            key, {scope for scope, county in self._alerts.items() if key in county} - wanted
        )
        now = time.monotonic()
        for place in targets:
            scope = place_scope(place.id)
            county = self._alerts.setdefault(scope, {})
            is_new = key not in county
            county[key] = alert
            self._v2_seen[(scope, key)] = now
            self._dispatch_alerts(scope)
            fired = f"{scope}|{key}"
            if is_new and fired not in self._event_fired:
                self._event_fired.add(fired)
                if now < self._priming_until or self._v2_loading > 0:
                    continue
                self._fire_alert_event(place, place.same, key, alert)

    def _expire_v2_alerts(self) -> None:
        """Drop an alert a long while after its end. Nothing on V2 is
        retained, so an end that was never heard would otherwise stay until
        the next reconnect."""
        now = time.time()
        for scope, county in list(self._alerts.items()):
            for key, alert in list(county.items()):
                end = _parse_time(alert.get("ends")) or _parse_time(alert.get("expires"))
                if end is not None and now - end > V2_ALERT_END_GRACE_SECONDS:
                    _LOGGER.debug("Alert %s on %s expired", key, scope)
                    self._v2_remove(key, {scope})

    def _schedule_v2_load(self, places: list[Place]) -> None:
        if not places:
            return
        self.entry.async_create_background_task(
            self.hass, self._async_load_v2_alerts(places), "wxalerts_load_alerts"
        )

    async def _async_load_v2_alerts(self, places: list[Place], attempt: int = 0) -> None:
        """Read the alerts in force at these places from the API and make them
        the state, then leave the feed to change it.

        Silent: what is already in force is current state, not news, so no
        event fires for it (the same reason the V1 priming window exists). An
        alert the state holds from before that the API no longer lists is
        removed; one the feed said something about during the load is kept, and
        one whose end the feed announced during the load is not brought back.
        A place the API could not answer for keeps what it had and is tried
        again a little later.
        """
        from .api import ApiError, async_alerts_at

        async with self._v2_load_lock:
            started = time.monotonic()
            self._v2_loading += 1
            failed: list[Place] = []
            try:
                snapshot: dict[str, list[dict[str, Any]]] = {}
                for place in places:
                    if place.id not in self.places or place.coord_key is None:
                        continue
                    try:
                        snapshot[place.id] = await async_alerts_at(
                            self.hass, place.latitude, place.longitude
                        )
                    except ApiError as err:
                        _LOGGER.debug("Could not load alerts for %s: %s", place.name, err)
                        failed.append(place)
                details: dict[str, dict[str, Any] | None] = {}
                for items in snapshot.values():
                    for item in items:
                        short_id = item.get("short_id")
                        if isinstance(short_id, str) and short_id not in details:
                            details[short_id] = await self._async_alert_detail(
                                short_id, refresh=False
                            )
                for place_id, items in snapshot.items():
                    if place_id in self.places:
                        self._apply_v2_snapshot(place_id, items, details, started)
            finally:
                self._v2_loading -= 1
        if failed and attempt < 3 and self.connected:
            delay = (30, 120, 300)[attempt]

            @callback
            def _retry(_now: Any) -> None:
                self.entry.async_create_background_task(
                    self.hass,
                    self._async_load_v2_alerts(failed, attempt + 1),
                    "wxalerts_load_alerts_retry",
                )

            self.entry.async_on_unload(async_call_later(self.hass, delay, _retry))

    def _apply_v2_snapshot(
        self,
        place_id: str,
        items: list[dict[str, Any]],
        details: dict[str, dict[str, Any] | None],
        started: float,
    ) -> None:
        scope = place_scope(place_id)
        county = self._alerts.setdefault(scope, {})
        listed: dict[str, dict[str, Any]] = {}
        for item in items:
            alert = from_api(item, details.get(item.get("short_id")))
            if alert is None or alert["status"] != V2_ALERT_STATUS_ACTIVE:
                continue
            if self._v2_ended.get(alert["short_id"], 0.0) >= started:
                continue
            listed[alert_key(self.v2_account or "", alert)] = alert
        changed = False
        for key in list(county):
            heard = self._v2_seen.get((scope, key), 0.0)
            if key not in listed and heard < started:
                county.pop(key)
                self._v2_seen.pop((scope, key), None)
                self._event_fired.discard(f"{scope}|{key}")
                changed = True
        for key, alert in listed.items():
            if key in county:
                continue
            county[key] = alert
            self._v2_seen[(scope, key)] = time.monotonic()
            self._event_fired.add(f"{scope}|{key}")
            changed = True
        if changed:
            self._dispatch_alerts(scope)

    # ===========================================================================
    # Alert state the entities read
    # ===========================================================================
    def alerts_for(self, same: str | None) -> list[dict[str, Any]]:
        """Active alerts for a county, most severe first."""
        if not same:
            return []
        alerts = [
            alert
            for alert in self._alerts.get(same, {}).values()
            if alert.get("status", "active") == "active"
        ]
        alerts.sort(key=_alert_rank)
        return alerts

    def alert_topics_for(self, same: str) -> dict[str, dict[str, Any]]:
        """Active alerts keyed by their full topic (stable hazard identity)."""
        return {
            topic: alert
            for topic, alert in self._alerts.get(same, {}).items()
            if alert.get("status", "active") == "active"
        }

    def highest_severity(self, same: str | None) -> str:
        alerts = self.alerts_for(same)
        if not alerts:
            return SEVERITY_NONE
        severity = alerts[0].get("severity")
        return severity if severity in SEVERITY_ORDER else SEVERITY_NONE

    def active_event_keys(self, same: str | None) -> set[str]:
        """Catalogue keys in effect for a county right now."""
        return {event_key_for(alert) for alert in self.alerts_for(same)}

    def alerts_for_event(self, same: str | None, key: str) -> list[dict[str, Any]]:
        """The live products behind one event type, most urgent first."""
        return [
            alert for alert in self.alerts_for(same) if event_key_for(alert) == key
        ]

    def has_event(self, same: str | None, key: str) -> bool:
        return any(event_key_for(alert) == key for alert in self.alerts_for(same))

    # ===========================================================================
    # Diagnostics
    # ===========================================================================
    def diagnostics(self) -> dict[str, Any]:
        return {
            "topics_version": self.topics_version,
            "connected": self.connected,
            "places_received": self.places_received,
            "place_count": len(self.places),
            "places": [
                {
                    "id": place.id,
                    "name": place.name,
                    "has_coordinates": place.coord_key is not None,
                    "same": place.same,
                }
                for place in self.places.values()
            ],
            "subscription_count": len(self._build_subscriptions()),
            "counties": self.same_codes,
            "alerts_per_county": {
                same: len(self.alerts_for(same)) for same in self._alerts
            },
            "storms_per_place": {
                place_id: [
                    {name: storm.get(name) for name in STORM_FIELDS}
                    for storm in self.storms_for(place_id)
                ]
                for place_id in self._storms
                if self._storms[place_id]
            },
            "conditions_per_place": {
                place_id: {
                    "station_id": obs.get(COND_STATION_ID),
                    "observed_at": obs.get(COND_OBSERVED_AT),
                    "fresh": self.conditions_for(place_id) is not None,
                }
                for place_id, obs in self._conditions.items()
            },
            "forecast_per_place": {
                place_id: {
                    "issued_at": fc.get(FC_ISSUED_AT),
                    "source": fc.get(FC_SOURCE),
                    "days": len(fc.get(FC_DAILY) or []),
                    "hours": len(fc.get(FC_HOURLY) or []),
                    "fresh": self.forecast_for(place_id) is not None,
                }
                for place_id, fc in self._forecasts.items()
            },
            "feed_online": self._status_online,
            "feed_age_seconds": None
            if self.feed_age is None
            else round(self.feed_age),
            "storms_available": self.storms_available,
            "deactivated_reason": self.deactivated_reason,
        }
