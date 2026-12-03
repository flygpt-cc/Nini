"""Admin dashboard for the relay: one HTML page and a Prometheus text view.

The page is loaded from `admin.html` (same package) and deliberately has **no
external references** (no CDN, no fonts, no analytics): it must render on a relay
box with no egress. It also contains no data when served — the numbers only
arrive from `/admin/api/stats`, which requires
`Authorization: Bearer <NINI_RELAY_ADMIN_TOKEN>`.

Why no `?token=` anywhere: query strings end up in access logs and browser
history. The token is typed into a password field and held in `sessionStorage`
(opt-in "remember" only), never in a URL.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

# Read next to this module: works from a source checkout and an unpacked wheel,
# and keeps the page out of Python string-literal line-length constraints.
ADMIN_HTML = (Path(__file__).with_name("admin.html")).read_text(encoding="utf-8")


def _prom_label(value: str) -> str:
    return value.replace("\\", "\\\\").replace("\n", "\\n").replace('"', '\\"')


def prometheus_text(snapshot: dict[str, Any]) -> str:
    """Render `snapshot()` as Prometheus text (no client identity in labels)."""
    machines = snapshot["machines"]
    clients = snapshot["clients"]
    frames = snapshot["frames"]
    payload = snapshot["bytes"]
    pairings = snapshot["pairings"]
    errors = snapshot["errors"]
    lines = [
        "# HELP nini_relay_uptime_seconds Seconds since this relay process started.",
        "# TYPE nini_relay_uptime_seconds gauge",
        f"nini_relay_uptime_seconds {snapshot['uptime_seconds']}",
        "# HELP nini_relay_machines_online Service daemons currently connected.",
        "# TYPE nini_relay_machines_online gauge",
        f"nini_relay_machines_online {machines['online']}",
        "# HELP nini_relay_machines_seen Distinct machine ids seen since start.",
        "# TYPE nini_relay_machines_seen gauge",
        f"nini_relay_machines_seen {machines['seen']}",
        "# HELP nini_relay_machine_connects_total Accepted /v1/agent connections.",
        "# TYPE nini_relay_machine_connects_total counter",
        f"nini_relay_machine_connects_total {machines['total_connects']}",
        "# HELP nini_relay_clients_online Bridged client sockets currently open.",
        "# TYPE nini_relay_clients_online gauge",
        f"nini_relay_clients_online {clients['online']}",
        "# HELP nini_relay_client_sessions_total Client sockets accepted since start.",
        "# TYPE nini_relay_client_sessions_total counter",
        f"nini_relay_client_sessions_total {clients['seen']}",
        "# HELP nini_relay_frames_total Bridged frames by direction.",
        "# TYPE nini_relay_frames_total counter",
        f'nini_relay_frames_total{{direction="c2m"}} {frames["c2m"]}',
        f'nini_relay_frames_total{{direction="m2c"}} {frames["m2c"]}',
        "# HELP nini_relay_bytes_total Bridged payload bytes by direction.",
        "# TYPE nini_relay_bytes_total counter",
        f'nini_relay_bytes_total{{direction="c2m"}} {payload["c2m"]}',
        f'nini_relay_bytes_total{{direction="m2c"}} {payload["m2c"]}',
        "# HELP nini_relay_pairing_registered_total Pairing codes registered by machines.",
        "# TYPE nini_relay_pairing_registered_total counter",
        f"nini_relay_pairing_registered_total {pairings['registered']}",
        "# HELP nini_relay_pairing_consumed_total Pairing codes consumed by clients.",
        "# TYPE nini_relay_pairing_consumed_total counter",
        f"nini_relay_pairing_consumed_total {pairings['consumed']}",
        "# HELP nini_relay_pairing_failed_total Rejected pairing attempts.",
        "# TYPE nini_relay_pairing_failed_total counter",
        f"nini_relay_pairing_failed_total {pairings['failed']}",
        "# HELP nini_relay_errors_total Protocol errors by kind.",
        "# TYPE nini_relay_errors_total counter",
    ]
    for kind in ("bad_frame", "rate_limited", "auth", "other"):
        lines.append(f'nini_relay_errors_total{{kind="{kind}"}} {errors[kind]}')
    lines.extend(
        [
            "# HELP nini_relay_http_pairing_requests_total HTTP pairing endpoint calls.",
            "# TYPE nini_relay_http_pairing_requests_total counter",
            f"nini_relay_http_pairing_requests_total {snapshot['http']['pairing_requests']}",
        ]
    )
    active = pairings["active"]
    if active is not None:
        lines.extend(
            [
                "# HELP nini_relay_pairing_active Live pairing codes in this backend.",
                "# TYPE nini_relay_pairing_active gauge",
                f"nini_relay_pairing_active {active}",
            ]
        )
    lines.append("# HELP nini_relay_machine_info Per-machine counters (label: machine id).")
    lines.append("# TYPE nini_relay_machine_info gauge")
    for row in snapshot["machine_table"]:
        label = _prom_label(str(row["machine"]))
        online = 1 if row["online"] else 0
        lines.append(
            f'nini_relay_machine_info{{machine="{label}",online="{online}"}} {row["connections"]}'
        )
        lines.append(f'nini_relay_machine_frames_total{{machine="{label}"}} {row["frames"]}')
        lines.append(f'nini_relay_machine_bytes_total{{machine="{label}"}} {row["bytes"]}')
    return "\n".join(lines) + "\n"
