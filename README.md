# WxAlerts for Home Assistant

[![Open your Home Assistant instance and open a repository in the Marketplace.](https://my.home-assistant.io/badges/hacs_repository.svg)](https://my.home-assistant.io/redirect/hacs_repository/?owner=wxalerts&repository=WxAlerts-HA&category=integration)
[![GitHub Release](https://img.shields.io/github/release/wxalerts/WxAlerts-HA.svg)](https://github.com/wxalerts/WxAlerts-HA/releases)
[![Validate](https://github.com/wxalerts/WxAlerts-HA/actions/workflows/validate.yml/badge.svg)](https://github.com/wxalerts/WxAlerts-HA/actions/workflows/validate.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Live **NWS alerts** and **storm cell alerts** for the places on your
[wxalerts.org](https://wxalerts.org) account. Push, not polling: alerts
arrive the moment they are published and clear the moment they end.

Home Assistant is a **Supporter** feature. See
[wxalerts.org/pricing](https://wxalerts.org/pricing/).

> Requires Home Assistant **2025.2.0** or newer.

## What you get

Every place saved on your WxAlerts account becomes a device in Home
Assistant, named `WxAlerts <place>`. Add, rename or delete a place on
wxalerts.org and Home Assistant follows within seconds, with no restart. A
device is only removed when the account lists other places but not that one;
if the list ever comes back empty, the devices stay and their entities show
as unavailable (delete them from the device page if you no longer want them).

Each place gets:

- **NWS alerts** for its county: an active alert sensor, the highest
  severity, a count with the full alert list, the top alert, and a binary
  sensor for each alert type you pick.
- **Storm cell alerts**: when a storm cell's forecast path threatens the
  place, a safety sensor turns on with the cell's arrival time, threat rung,
  probabilities, speed, bearing and distance.
- **Weather**: current conditions from the nearest observing station
  (temperature, dew point, feels like, humidity, wind, pressure, visibility,
  rain in the last hour) and a `weather` entity with daily and hourly
  forecasts.
- **Device triggers** for every NWS alert type and for storm cell episodes,
  ready in the automation editor with nothing to configure.

## Installation

### 1. Install from the Marketplace

Home Assistant 2026.11 and newer has the Marketplace built in, where it
replaced HACS.

1. Open **Settings**, **Marketplace** and choose **Add from link**, or use
   [this link](https://my.home-assistant.io/redirect/hacs_repository/?owner=wxalerts&repository=WxAlerts-HA&category=integration),
   which opens the repository in your own Home Assistant.
2. Enter `wxalerts/WxAlerts-HA` and choose **Add**. The first time you add a
   repository from a link, Home Assistant asks you to connect a GitHub
   account. That connection only reads public information.
3. Open **WxAlerts** in the list and choose **Install**. The setup in step 2
   below opens by itself, with no restart.

On Home Assistant 2026.10 and older, use HACS: open the menu, choose **Custom
repositories**, add `https://github.com/wxalerts/WxAlerts-HA` with category
**Integration**, install **WxAlerts** and restart Home Assistant.

Manual install: copy `custom_components/wxalerts` into your
`config/custom_components` folder and restart.

### 2. Add the integration and sign in

After a Marketplace install the setup is already open. Otherwise: **Settings**,
**Devices & services**, **Add integration**, **WxAlerts**.
A browser window opens on wxalerts.org: sign in with your WxAlerts account
and approve. That is all. The integration registers this Home Assistant with
your account, gets its own broker login, and creates one device per place.

Sign-in returns to Home Assistant through
[My Home Assistant](https://my.home-assistant.io/), which is on by default
(the `my` integration, part of `default_config`). Keep it enabled.

### Plans and instances

- Free accounts see a short note that Home Assistant needs the Supporter
  plan, with a link to upgrade.
- Supporter includes 1 Home Assistant instance. Each Top-up pack adds 1 more.
- Every instance is listed on wxalerts.org under **Account**, **Home
  Assistant**, with when it was added and last seen, and can be revoked on
  its own. A full quota shows a note in the setup dialog with the same
  choices: revoke one, or add a Top-up.
- Setting the integration up again on the same Home Assistant reuses its slot.
- **Revoking sticks.** An instance revoked on the website stops and shows a
  repair: "This Home Assistant was removed from your WxAlerts account". Its
  devices stay, with every entity unavailable, so nothing in your dashboards
  or automations is deleted. It never signs itself back up; to add it back,
  open the re-authenticate prompt and sign in.
- If a plan lapses or packs drop, the newest instances beyond the quota are
  paused first. A paused instance shows a repair with the way to upgrade and
  resumes on its own once it is covered again.

## Entities and events

Entity ids below are for a place named Home.

### Per place

- `binary_sensor.wxalerts_home_storm_cell_approaching`: on while a storm cell
  threatens the place. `device_class: safety`. Attributes: `storm_id`,
  `episode`, `eta_min`, `rung`, `rung_label`, `threat`, `prob_severe`,
  `prob_tor`, `prob_hail`, `prob_wind`, `speed_kmh`, `bearing_deg`,
  `distance_km`, `updated_at`, `storm_count`, `feed_age_seconds`.
- `sensor.wxalerts_home_storm_cell_eta`: minutes until the most threatening
  cell arrives. Counts down between updates. Unknown with no storm.
- `sensor.wxalerts_home_storm_cell_threat`: the threat rung as an enum:
  `none`, `thunderstorm_risk`, `thunderstorm_detected`, `tornado_risk`,
  `tornado_risk_high`, `tornado_detected`, `tornado_confirmed` (plus the
  outlook and wind rungs if the server sends them).
- `binary_sensor.wxalerts_home_active_alert`: on when any NWS alert is live
  for the place's county. `device_class: safety`.
- `sensor.wxalerts_home_highest_severity`: `Extreme`, `Severe`, `Moderate`,
  `Minor` or `None`.
- `sensor.wxalerts_home_active_alerts`: the count, with the full alert list
  (event type, headline, instruction, times) in attributes for Markdown
  cards.
- `sensor.wxalerts_home_top_alert`: the most urgent alert by name, ranked by
  severity and then by significance, so a warning outranks a watch.
- `binary_sensor.wxalerts_home_tornado_warning` and one more per alert type
  you select in the integration options. A fresh install selects the
  warnings that can harm someone asleep: Tornado, Severe Thunderstorm, Flash
  Flood, Extreme Wind, Hurricane, Blizzard, Ice Storm, Snow Squall and
  Tsunami.

Current conditions, from the observing station nearest the place:

- `weather.wxalerts_home`: current conditions plus a 7 day **daily** and 48
  hour **hourly** forecast, so the weather card shows both tabs. Attributes
  `station`, `station_id`, `distance_km` and `observed_at`. Hours that have
  finished and days that have passed drop off on their own; use the
  `weather.get_forecasts` action in automations. Current conditions and the
  forecast are independent: either one missing leaves the other working, and
  a forecast issued more than 24 hours ago is withdrawn.
- `sensor.wxalerts_home_temperature`, `_dew_point`, `_feels_like`,
  `_humidity`, `_wind_speed`, `_wind_gust`, `_wind_bearing`, `_pressure`,
  `_visibility` and `_precipitation_last_hour`: proper device classes, so
  Home Assistant shows them in your unit system and keeps statistics.
- `sensor.wxalerts_home_condition`: the observed weather in words, with the
  stable `condition_code` as an attribute.

Condition codes map to Home Assistant conditions as follows: clear is sunny
by day and clear-night by night; partly cloudy is partlycloudy; cloudy and
overcast are cloudy; fog, haze, smoke and dust are fog; drizzle, rain and
showers are rainy; heavy rain is pouring; freezing rain, sleet and rain with
snow are snowy-rainy; snow and heavy snow are snowy; hail is hail;
thunderstorm is lightning-rainy; squall is windy-variant; funnel cloud and
tornado are exceptional.

Values are rounded: one decimal for temperatures, wind, pressure, visibility
and rain, whole numbers for humidity and bearing. A station with no name
(APRS and CWOP) shows its id, such as `KN4OQW-13`.

These are unavailable when the latest observation is more than two hours old
or missing, and a reading the station did not report is unknown.

When several storm cells threaten one place, the one with the highest rung
drives these entities, and the soonest arrival breaks a tie.

A place with no county (offshore, outside the US) gets storm cells; its
alert entities show as unavailable.

### Account wide (device `WxAlerts`)

- `sensor.wxalerts_feed_age`: seconds since the WxAlerts server last
  reported in. Keeps rising on its own if the server goes quiet.
- `binary_sensor.wxalerts_connected`: the broker connection.

If the feed stops reporting for 15 minutes, or reports itself offline, the
storm cell entities turn unavailable rather than claiming the sky is clear.

### Map markers

`geo_location` entities, one per live alert with a shape per place, at the
polygon's centre, named like `geo_location.wxalerts_home_tornado_warning` and
attached to the place's device. The polygon itself is the `geometry`
attribute. They vanish when the alert ends and go with the place.

### Events

- `wxalerts_storm_cell`: a storm cell episode opened or escalated for a
  place. Data: `episode` (`open` or `escalate`), `place_id`, `place_name`,
  `storm_id`, `eta_min`, `rung`, `rung_label`, `threat`, the four
  probabilities, `speed_kmh`, `bearing_deg`, `distance_km`, `issued_at`,
  `updated_at`.
- `wxalerts_alert`: a new NWS alert for a place. Data includes `place_id`,
  `place_name`, `event`, `event_type`, `severity`, `headline`,
  `instruction`, `onset`, `ends`.
- `wxalerts_hazard`: an alert type began or ended for a place. Data:
  `place_id`, `place_name`, `event_type`, `event`, `action` (`begin` or
  `end`), `severity`, `headline`, `ends`.

None of these fire for what is already in effect when Home Assistant starts
or reconnects, so a restart never re-announces a warning.

### Device triggers

Pick a place device in the automation editor. Every NWS alert type is listed
as *begins* and *ends*, plus **Storm cell approaching** and **Storm cell
threat escalates**. Nothing is added to the entity registry for the types you
did not select as sensors.

## Automation examples

### Storm cell approaching

```yaml
automation:
  - alias: "Storm cell heading for home"
    trigger:
      - platform: event
        event_type: wxalerts_storm_cell
        event_data:
          place_name: Home
    action:
      - service: notify.mobile_app_phone
        data:
          title: "{{ trigger.event.data.rung_label }}"
          message: >
            A storm cell is about {{ trigger.event.data.eta_min | round(0) }}
            minutes from {{ trigger.event.data.place_name }}, moving at
            {{ trigger.event.data.speed_kmh | round(0) }} km/h.
```

Or on the sensor, which also covers a storm that was already approaching
when Home Assistant started:

```yaml
automation:
  - alias: "Close the garage when a storm cell approaches"
    trigger:
      - platform: state
        entity_id: binary_sensor.wxalerts_home_storm_cell_approaching
        from: "off"
        to: "on"
    action:
      - service: cover.close_cover
        target:
          entity_id: cover.garage_door
```

Trigger `from: "off"`: a stale feed makes the sensor unavailable, and
`unavailable` to `on` means the feed recovered, not that a new storm arrived.

### Life-safety warnings

```yaml
automation:
  - alias: "Tornado warning at home"
    trigger:
      - platform: state
        entity_id: binary_sensor.wxalerts_home_tornado_warning
        from: "off"
        to: "on"
    action:
      - service: notify.mobile_app_phone
        data:
          title: "Tornado Warning"
          message: >
            {{ state_attr('binary_sensor.wxalerts_home_tornado_warning',
            'alerts')[0].instruction }}
          data:
            push:
              interruption-level: critical
      - service: light.turn_on
        target:
          entity_id: light.hallway
        data:
          color_name: red
```

Every warning for any place, in one automation:

```yaml
automation:
  - alias: "Any warning for any place"
    trigger:
      - platform: event
        event_type: wxalerts_hazard
        event_data:
          action: begin
    condition:
      - "{{ trigger.event.data.event_type.endswith('_warning') }}"
    action:
      - service: notify.mobile_app_phone
        data:
          title: "{{ trigger.event.data.event }}"
          message: "{{ trigger.event.data.place_name }}: {{ trigger.event.data.headline }}"
```

## Options

**Settings**, **Devices & services**, **WxAlerts**, **Configure**: pick the
alert types that get a binary sensor on each place. Everything else stays
available as a device trigger. Places are managed on wxalerts.org.

## Upgrading from 0.x

1.0 is a breaking release.

- **Places replace Home Assistant zones.** Save the places you care about on
  wxalerts.org; they arrive as devices on their own.
- **Lightning is removed** in favour of storm cell alerts. All lightning
  sensors, the lightning devices, person tracking and the lightning options
  are gone.
- **Signing in to your WxAlerts account replaces the shared public login.**

What happens on upgrade:

1. The entry is migrated and every 0.x entity and device (county, zone and
   lightning) is removed from the registry, so nothing lingers as
   unavailable.
2. Your alert type selection is kept.
3. Home Assistant shows a **re-authenticate** prompt for WxAlerts. Open it,
   sign in to wxalerts.org, and your places appear.

Automations that pointed at 0.x entities need repointing: the new ids are
`binary_sensor.wxalerts_<place>_...` per place. Automations on the
`wxalerts_alert` and `wxalerts_hazard` events now get `place_id` and
`place_name` instead of `location` and `zone`.

## Troubleshooting

- **"Home Assistant needs the Supporter plan"**: upgrade at
  [wxalerts.org/pricing](https://wxalerts.org/pricing/), then add the
  integration again.
- **"All Home Assistant instance slots are in use"**: revoke an instance you
  no longer use on wxalerts.org (Account, Home Assistant), or add a Top-up
  pack for one more.
- **Sign-in window never returns to Home Assistant**: My Home Assistant must
  be enabled, and its instance URL must point at this Home Assistant.
- **"This Home Assistant was removed from your WxAlerts account"**: it was
  revoked on wxalerts.org. Open the re-authenticate prompt and sign in to add
  it back, or delete the integration if that was the intent.
- **"More Home Assistant instances than your plan includes" or "Supporter
  plan ended"**: revoke another instance or add a Top-up pack, or renew the
  plan. WxAlerts resumes on its own within six hours, or right away after a
  restart.
- **Re-authenticate prompt after it was working**: the sign-in expired or was
  revoked. A rotated broker password is renewed on its own; the prompt only
  appears when that is not possible. Open it and sign in again.
- **No devices after setup**: the account has no saved places yet. Add one on
  wxalerts.org and it appears within seconds.
- **Alert entities unavailable for a place**: the place has no US county
  (offshore or outside the US). Storm cells still work.
- **Storm cell entities unavailable**: check `sensor.wxalerts_feed_age` and
  `binary_sensor.wxalerts_connected`. Unavailable means the feed has not
  reported for 15 minutes or Home Assistant is offline, never that the sky
  is clear.
- **Some counties have no alerts**: on the V1 topics the broker allows 20
  subscriptions per client, which covers 17 distinct counties. A warning in the
  log names how many were left out. The V2 topics have no such limit.
- **Diagnostics**: on the integration page, open the menu and choose
  **Download diagnostics**. The sign-in token, broker login, instance id and
  place coordinates are redacted.

## How it connects

Signing in is OAuth2 with PKCE against the wxalerts.org identity provider.
With that sign-in the integration registers this Home Assistant instance at
`api.wxalerts.org` and receives a broker login for it alone. If the broker
ever rejects that login, the integration first checks the instance's standing
with the account: a revoked or paused instance is reported and left alone;
otherwise it refreshes the sign-in and registers again for a fresh login
before asking you for anything.

At start-up and every six hours the integration sends a heartbeat with this
Home Assistant's name. That is what the website shows as "last seen", and how
a revoke or a plan change reaches Home Assistant.

The feed is one MQTT v5 connection over websockets to
`wss://mqtt.wxalerts.org/mqtt` (port 443), using that login. It subscribes to your
account's topics (`wxalerts/u/<username>/#`: places, storm cells, current
conditions, forecasts and the feed status) and to the public alert tree of each county your places are in.
Everything is retained, so every entity is correct the moment Home Assistant
starts, with no polling.

### The newer topic set (MQTT V2)

When the API advertises it (the registration and every heartbeat carry
`topics_version: 2`, the account's MQTT key as `v2_key` and this instance's key), the integration
uses the V2 topics instead and reconnects once to switch. Until then, and
against an API that has never heard of V2, it keeps using the topics above;
an instance moves back on its own if the API stops advertising V2.

- **Two subscriptions, however many places you have**: `V2/<account>/NWS/#`
  (your alerts, already filtered to your places) and
  `V2/<account>/HA/<instance>/#` (places, storm cells, current conditions,
  forecasts and the feed status, with the same subtopics and payloads as
  before). The county limit above no longer applies, and a place with no
  county now gets alerts too.
- **`<account>` is your account's MQTT key**: 12 characters (lower case
  letters and digits, no `l`, `o`, `0` or `1`) that do not reveal your
  account number. While the API still sends the integer account id
  (`v2_user_id`) and no key, the integration uses that id in its place; once
  the API sends the key it switches to it with one reconnect. Diagnostics
  redact the account segment.
- **Alerts belong to places**, not counties. Two places in one county no
  longer share an alert: a polygon warning shows only on the places inside it.
  A partial cancellation removes the alert from the places it releases and
  keeps it on the others.
- **Alerts are not retained on V2.** On start and after every reconnect the
  integration reads the alerts in force at each place from the public API
  (`GET /alerts/at`), silently (no events for what was already in effect), then
  applies the feed's updates on top. Alerts that ended while the connection
  was down disappear, and a place you add is loaded straight away. If the API
  cannot be reached the places keep what they had and it tries again after 30
  seconds, 2 minutes and 5 minutes.
- **What a V2 alert message lacks is read from the API.** A V2 alert has a
  short id, no description or instruction and a simplified shape. For each
  alert the integration fetches `GET /alerts/page/<short id>` and fills in the
  numeric `id`, the `instruction` and the description. If that fails the
  alert still shows, with `id` and `instruction` empty until the next update.
  Everything else the entities show (event, severity, urgency, certainty,
  headline, onset, ends, VTEC action, geometry) comes from the message. An
  alert loaded at start-up has no VTEC `action` until the feed says
  something about it.
- **A missed cancel**: nothing is retained, so an alert whose end was never
  heard is dropped an hour after its end time, and corrected by the next
  reconnect.

## Development

```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements-test.txt
.venv/bin/python -m pytest            # the full suite, no network
WXALERTS_HA_USERNAME=ha-... WXALERTS_HA_PASSWORD=... \
  .venv/bin/python -m pytest -m live  # against the production broker
```

The default run fakes the MQTT transport, so it is deterministic and offline.
The live tests take a broker login created with the website's advanced
"create credentials manually" option. `FeedClient` in `coordinator.py` is the
whole MQTT surface and `api.py` the whole account API surface; every topic
name, payload field, URL and the OAuth client id live in `const.py`.

Leave `custom_components/wxalerts/brand/icon.png` where it is. Home Assistant
2026.3 and later serve a custom integration's icon straight out of that
folder, and HACS validation fails without it.

## Contributing

Issues and pull requests are welcome at
[github.com/wxalerts/WxAlerts-HA](https://github.com/wxalerts/WxAlerts-HA).
CI runs hassfest, HACS validation and the test suite.

## License

MIT. See [LICENSE](LICENSE).
