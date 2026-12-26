#!/usr/bin/env python3
"""LangChain pre-swap safety gate backed by two Apify Actors.

A swap is only as safe as the token contract and the pool it trades in, so this
example wires both checks into one guard an agent can call before it signs
anything:

1. `syncedge_solutions/token-honeypot-detector` — contract analysis plus live
   on-chain reads (transfer logic, fees, blacklist, pause, upgradeability).
   Billed **$0.01 per validated token**.
2. `syncedge_solutions/liquidity-pool-scanner` — every pool of the token with
   its WETH-denominated TVL. Billed **$0.002 per returned pool row**.

The guard turns both rows into one verdict — `SAFE` (proceed), `MONITOR`
(review) or `BLOCK` (avoid) — and exposes it to a LangChain agent as three
tools: `pre_swap_guard`, `check_token_honeypot`, `scan_liquidity_pools`.

Requires Python 3.9+, `pip install apify-client langchain-core` (plus
`langchain-openai` only for `--llm`).

Quickstart
----------

    export APIFY_TOKEN=...   # https://console.apify.com/settings/integrations
    python langchain_pre_swap_guard.py --token base:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913

No token and no network? The verdict logic runs on bundled fixtures:

    python langchain_pre_swap_guard.py --dry-run safe
    python langchain_pre_swap_guard.py --dry-run thin --json
    python langchain_pre_swap_guard.py --dry-run blocked

Use it from an agent
--------------------

    from langchain_openai import ChatOpenAI
    from langchain_pre_swap_guard import build_langchain_tools

    tools = build_langchain_tools()                        # name + description + args for the model
    model = ChatOpenAI(model="gpt-4o-mini").bind_tools(tools)

    # or hand `tools` to create_tool_calling_agent / create_react_agent /
    # any LangGraph graph: each tool returns compact JSON, never prose.

Every result is heuristic telemetry from public on-chain data at run time. It
is not financial advice, and a passing check cannot prove a token is sellable.
"""

from __future__ import annotations

import argparse
import inspect
import json
import os
import sys
from datetime import timedelta
from typing import Any, Dict, List, Optional, Tuple

HONEYPOT_ACTOR = "syncedge_solutions/token-honeypot-detector"
LIQUIDITY_ACTOR = "syncedge_solutions/liquidity-pool-scanner"

#: Published pay-per-event prices, used for the cost line of every verdict.
HONEYPOT_PRICE_USD = 0.01
LIQUIDITY_ROW_PRICE_USD = 0.002

DEFAULT_CHAIN = "base"
#: Deepest pool must hold at least this much WETH-denominated TVL to pass.
DEFAULT_MIN_TVL_WETH = 1.0
DEFAULT_MAX_POOLS = 5
#: How long to wait for one Actor run before giving up.
RUN_WAIT_SECONDS = 300

DISCLAIMER = (
    "Heuristic telemetry from public on-chain data, snapshotted at run time. "
    "Not financial advice; a passing check cannot prove a token is sellable."
)

#: Honeypot verdicts a token can never trade through.
BLOCKING_RECOMMENDATIONS = frozenset({"BLOCK", "INVALID_INPUT"})

#: Verdict → what an agent should do with it.
ACTIONS = {"SAFE": "proceed", "MONITOR": "review", "BLOCK": "avoid"}

#: Pool-row fields kept in a verdict (the Actor's rows carry more).
POOL_FIELDS = (
    "dex",
    "poolType",
    "poolAddress",
    "quoteSymbol",
    "fee",
    "tickSpacing",
    "stable",
    "priceQuotePerToken",
    "liquidityWeth",
    "tvlWethEstimate",
    "tokenSymbol",
)


class MissingTokenError(RuntimeError):
    """Raised when `APIFY_TOKEN` is missing and a live Actor run is requested."""


class ActorRunError(RuntimeError):
    """Raised when an Actor run does not end in `SUCCEEDED`."""

    def __init__(self, message: str, run_id: Optional[str] = None, status: Optional[str] = None) -> None:
        super().__init__(message)
        self.run_id = run_id
        self.status = status


def _field(obj: Any, *names: str, default: Any = None) -> Any:
    """Read the first present field off a dict *or* an object.

    `apify-client` 1.x/2.x hand back dicts with camelCase keys, 3.x hands back
    models with snake_case attributes, so every read goes through this helper.
    """
    if obj is None:
        return default
    for name in names:
        if isinstance(obj, dict):
            if name in obj:
                return obj[name]
        elif hasattr(obj, name):
            return getattr(obj, name)
    return default


def get_client() -> Any:
    """Build an `ApifyClient` from `APIFY_TOKEN` (`apify-client` imported lazily)."""
    token = os.environ.get("APIFY_TOKEN")
    if not token:
        raise MissingTokenError(
            "APIFY_TOKEN is not set. Create a token at "
            "https://console.apify.com/settings/integrations, or run with --dry-run."
        )
    try:
        from apify_client import ApifyClient
    except ImportError as error:  # pragma: no cover - depends on the environment
        raise MissingTokenError("pip install apify-client to run the Actors") from error
    return ApifyClient(token)


def _call_actor(client: Any, slug: str, run_input: Dict[str, Any], wait_seconds: int = RUN_WAIT_SECONDS) -> Any:
    """Run one Actor to completion and return the run object.

    `apify-client` renamed its wait argument (`wait_secs` → `wait_duration`), so
    the kwargs are picked from the client's own signature.
    """
    actor = client.actor(slug)
    kwargs: Dict[str, Any] = {}
    try:
        params = inspect.signature(actor.call).parameters
    except (TypeError, ValueError):  # pragma: no cover - exotic callables
        params = {}
    if "wait_duration" in params:
        kwargs["wait_duration"] = timedelta(seconds=wait_seconds)
    elif "wait_secs" in params:
        kwargs["wait_secs"] = wait_seconds
    if "logger" in params:
        kwargs["logger"] = None  # keep Actor run logs out of the agent's output

    run = actor.call(run_input=run_input, **kwargs)
    if run is None:
        raise ActorRunError(f"{slug} did not finish within {wait_seconds}s")
    status = _field(run, "status")
    if status != "SUCCEEDED":
        run_id = _field(run, "id")
        raise ActorRunError(
            f"{slug} finished with status {status} (run {run_id}). "
            f"Details: https://console.apify.com/actors/runs/{run_id}",
            run_id=run_id,
            status=status,
        )
    return run


def _dataset_items(client: Any, run: Any, limit: int = DEFAULT_MAX_POOLS) -> List[Dict[str, Any]]:
    """Read up to `limit` rows from a run's default dataset."""
    dataset_id = _field(run, "defaultDatasetId", "default_dataset_id")
    if not dataset_id:
        return []
    page = client.dataset(dataset_id).list_items(limit=limit)
    items = _field(page, "items", default=[]) or []
    return [row for row in items if isinstance(row, dict)]


def _number(value: Any) -> Optional[float]:
    """Return `value` as a float when it really is a number, else None."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value)


def _trim_checks(checks: Any) -> List[Dict[str, Any]]:
    """Keep the per-check table, with each `detail` cut to 200 characters."""
    trimmed: List[Dict[str, Any]] = []
    for check in checks if isinstance(checks, list) else []:
        if not isinstance(check, dict):
            continue
        detail = check.get("detail")
        if isinstance(detail, str) and len(detail) > 200:
            detail = f"{detail[:199]}…"
        trimmed.append({"id": check.get("id"), "status": check.get("status"), "detail": detail})
    return trimmed


def _pick_pool(row: Dict[str, Any]) -> Dict[str, Any]:
    """Keep only the documented pool fields."""
    return {key: row[key] for key in POOL_FIELDS if key in row}


def _deepest_pool(pool_rows: List[Dict[str, Any]]) -> Tuple[Optional[Dict[str, Any]], Optional[float]]:
    """The pool with the largest WETH-denominated TVL, plus that TVL."""
    best_row: Optional[Dict[str, Any]] = None
    best_tvl: Optional[float] = None
    for row in pool_rows:
        tvl = _number(row.get("tvlWethEstimate"))
        if tvl is None:  # Uniswap V4 rows leave tvlWethEstimate null
            tvl = _number(row.get("liquidityWeth"))
        if tvl is None:
            continue
        if best_tvl is None or tvl > best_tvl:
            best_row, best_tvl = row, tvl
    return best_row, best_tvl


def verdict_from(
    honeypot_row: Any,
    pool_rows: Optional[Iterable[Dict[str, Any]]] = None,
    *,
    min_tvl_weth: float = DEFAULT_MIN_TVL_WETH,
) -> Dict[str, Any]:
    """Turn the two Actor outputs into one verdict.

    Pure: no I/O, no clock access, no network — so `--dry-run` and the unit tests
    exercise exactly the logic a live run uses.

    Rules, in order:
      * no honeypot row, a `BLOCK` / `INVALID_INPUT` recommendation, or
        `safe != true` → `BLOCK` (avoid)
      * no readable pool liquidity, or the deepest pool below `min_tvl_weth`
        WETH of TVL → `MONITOR` (review)
      * otherwise → `SAFE` (proceed)
    """
    hp = honeypot_row if isinstance(honeypot_row, dict) else {}
    pools = [row for row in (pool_rows or []) if isinstance(row, dict)]
    recommendation = str(hp.get("recommendation") or "INVALID_INPUT").upper()
    warnings = [str(item) for item in (hp.get("warnings") or [])]
    errors = [str(item) for item in (hp.get("errors") or [])]
    deepest, best_tvl = _deepest_pool(pools)
    reasons: List[str] = []

    if not hp:
        verdict = "BLOCK"
        reasons.append("the honeypot check returned no verdict row, so the token is unverified")
    elif recommendation in BLOCKING_RECOMMENDATIONS or hp.get("safe") is not True:
        verdict = "BLOCK"
        reasons.append(f"honeypot verdict is {recommendation} (safe={hp.get('safe')})")
        reasons.extend(errors[:3])
        reasons.extend(warnings[:3])
    elif best_tvl is None:
        verdict = "MONITOR"
        reasons.append("no pool with readable liquidity was found, so depth is unknown")
    elif best_tvl < min_tvl_weth:
        verdict = "MONITOR"
        reasons.append(
            f"deepest pool holds about {best_tvl:g} WETH of TVL, below the {min_tvl_weth:g} WETH floor"
        )
    else:
        verdict = "SAFE"
        reasons.append(f"honeypot verdict is {recommendation} (safe=true)")
        reasons.append(f"deepest pool holds about {best_tvl:g} WETH of TVL")

    liquidity_charge = round(LIQUIDITY_ROW_PRICE_USD * len(pools), 4)
    return {
        "verdict": verdict,
        "action": ACTIONS[verdict],
        "allowed": verdict == "SAFE",
        "token": {
            "address": hp.get("tokenAddress"),
            "chain": hp.get("chain"),
            "symbol": hp.get("symbol"),
        },
        "honeypot": {
            "safe": hp.get("safe"),
            "recommendation": recommendation,
            "riskScore": hp.get("riskScore"),
            "warnings": warnings,
            "errors": errors,
            "checks": _trim_checks(hp.get("checks")),
        },
        "liquidity": {
            "poolCount": len(pools),
            "bestTvlWeth": best_tvl,
            "minTvlWeth": min_tvl_weth,
            "bestPool": _pick_pool(deepest) if deepest else None,
            "pools": [_pick_pool(row) for row in pools],
        },
        "reasons": reasons,
        "cost": {
            "honeypotUsd": HONEYPOT_PRICE_USD,
            "liquidityUsd": liquidity_charge,
            "totalUsd": round(HONEYPOT_PRICE_USD + liquidity_charge, 4),
        },
        "disclaimer": DISCLAIMER,
    }


def check_token_honeypot(
    token: str,
    chain: str = DEFAULT_CHAIN,
    *,
    wallet_address: Optional[str] = None,
    check_source_code: bool = True,
    client: Any = None,
) -> Dict[str, Any]:
    """Run `token-honeypot-detector` for one token. Costs $0.01 per validated token."""
    client = client or get_client()
    run_input: Dict[str, Any] = {
        "token": token,
        "defaultChain": chain,
        "checkSourceCode": check_source_code,
    }
    if wallet_address:
        run_input["walletAddress"] = wallet_address
    run = _call_actor(client, HONEYPOT_ACTOR, run_input)
    rows = _dataset_items(client, run, limit=1)
    return {"runId": _field(run, "id"), "row": rows[0] if rows else {}}


def scan_liquidity_pools(
    token: str,
    chain: str = DEFAULT_CHAIN,
    *,
    max_pools: int = DEFAULT_MAX_POOLS,
    min_tvl_weth: Optional[float] = None,
    client: Any = None,
) -> Dict[str, Any]:
    """Run `liquidity-pool-scanner` in `scan` mode. Costs $0.002 per returned row.

    Rows filtered out by the Actor (`minTvlWeth`) are free, so pass
    `min_tvl_weth` when you only care about pools with real depth.
    """
    client = client or get_client()
    run_input: Dict[str, Any] = {
        "mode": "scan",
        "token": token,
        "defaultChain": chain,
        "maxPools": max_pools,
        "sortBy": "tvl",
    }
    if min_tvl_weth is not None:
        run_input["minTvlWeth"] = min_tvl_weth
    run = _call_actor(client, LIQUIDITY_ACTOR, run_input)
    rows = _dataset_items(client, run, limit=max(max_pools, 1))
    return {"runId": _field(run, "id"), "rows": rows}


def pre_swap_guard(
    token: str,
    chain: str = DEFAULT_CHAIN,
    *,
    min_tvl_weth: float = DEFAULT_MIN_TVL_WETH,
    max_pools: int = DEFAULT_MAX_POOLS,
    wallet_address: Optional[str] = None,
    client: Any = None,
) -> Dict[str, Any]:
    """Honeypot check, then liquidity scan, then one verdict.

    The liquidity scan is skipped when the honeypot already says `BLOCK`, so a
    blocked token costs one token validation ($0.01) and nothing more. A passing
    token costs $0.01 + $0.002 × returned pool rows.
    """
    client = client or get_client()
    honeypot = check_token_honeypot(token, chain, wallet_address=wallet_address, client=client)
    hp_row = honeypot["row"]

    blocked = (
        str(hp_row.get("recommendation") or "").upper() in BLOCKING_RECOMMENDATIONS
        or hp_row.get("safe") is not True
    )
    pool_rows: List[Dict[str, Any]] = []
    liquidity_run_id: Optional[str] = None
    if not blocked:
        scan = scan_liquidity_pools(token, chain, max_pools=max_pools, client=client)
        pool_rows = scan["rows"]
        liquidity_run_id = scan["runId"]

    result = verdict_from(hp_row, pool_rows, min_tvl_weth=min_tvl_weth)
    result["runs"] = {"honeypot": honeypot["runId"], "liquidity": liquidity_run_id}
    return result


def format_verdict(result: Dict[str, Any]) -> str:
    """One-screen human summary of a verdict (what `--json` is not asked for)."""
    token = result.get("token") or {}
    honeypot = result.get("honeypot") or {}
    liquidity = result.get("liquidity") or {}
    cost = result.get("cost") or {}
    best_pool = liquidity.get("bestPool") or {}

    depth = liquidity.get("bestTvlWeth")
    if depth is None:
        liquidity_line = f"liquidity: {liquidity.get('poolCount')} pool(s) · no readable TVL"
    else:
        liquidity_line = (
            f"liquidity: {liquidity.get('poolCount')} pool(s) · deepest {depth} WETH "
            f"(floor {liquidity.get('minTvlWeth')} WETH)"
            + (f" · {best_pool.get('dex')} {best_pool.get('poolAddress')}" if best_pool else "")
        )

    lines = [
        f"VERDICT: {result['verdict']} — {result['action']}",
        f"token: {token.get('symbol') or 'unknown symbol'} on {token.get('chain')} ({token.get('address')})",
        (
            f"honeypot: {honeypot.get('recommendation')} · riskScore {honeypot.get('riskScore')} · "
            f"{len(honeypot.get('warnings') or [])} warning(s)"
        ),
        liquidity_line,
        "reasons:",
    ]
    lines.extend(f"  - {reason}" for reason in result.get("reasons") or [])
    lines.append(f"cost: ${cost.get('totalUsd', 0):.4f} (Apify pay-per-event)")
    lines.append(result.get("disclaimer", DISCLAIMER))
    return "\n".join(lines)


#: Bundled Actor rows for `--dry-run`, shaped like the real dataset rows.
FIXTURE_SAFE_HONEYPOT: Dict[str, Any] = {
    "chain": "base",
    "tokenAddress": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    "symbol": "USDC",
    "decimals": 6,
    "safe": True,
    "recommendation": "SAFE",
    "riskScore": 0,
    "warnings": [],
    "errors": [],
    "checks": [
        {"id": "honeypot", "status": "pass", "detail": "Transfer simulation succeeded"},
        {"id": "feeOnTransfer", "status": "pass", "detail": "No fee or tax detected in the transfer path"},
        {"id": "blacklist", "status": "pass", "detail": "No blacklist or pause logic found"},
    ],
    "validatedAt": "2026-01-01T00:00:00.000Z",
}

FIXTURE_SAFE_POOLS: List[Dict[str, Any]] = [
    {
        "chain": "base",
        "dex": "uniswapV3",
        "poolType": "v3",
        "poolAddress": "0x7f0f2b1c9a4d5e6f8b3c2d1e0f9a8b7c6d5e4f3a",
        "tokenSymbol": "USDC",
        "quoteSymbol": "WETH",
        "fee": 500,
        "tickSpacing": 10,
        "priceQuotePerToken": 0.00029,
        "liquidityWeth": 512.4,
        "tvlWethEstimate": 1024.8,
    },
    {
        "chain": "base",
        "dex": "aerodromeSlipstream",
        "poolType": "slipstream",
        "poolAddress": "0x1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b",
        "tokenSymbol": "USDC",
        "quoteSymbol": "WETH",
        "fee": 100,
        "tickSpacing": 1,
        "priceQuotePerToken": 0.00029,
        "liquidityWeth": 210.5,
        "tvlWethEstimate": 210.5,
    },
]

FIXTURE_THIN_HONEYPOT: Dict[str, Any] = {
    "chain": "base",
    "tokenAddress": "0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed",
    "symbol": "DEGEN",
    "decimals": 18,
    "safe": True,
    "recommendation": "MONITOR",
    "riskScore": 15,
    "warnings": ["UPGRADEABLE TOKEN: the EIP-1967 implementation slot is set"],
    "errors": [],
    "checks": [
        {"id": "honeypot", "status": "pass", "detail": "Transfer simulation succeeded"},
        {"id": "upgradeable", "status": "warn", "detail": "Implementation slot is set (EIP-1967)"},
    ],
    "validatedAt": "2026-01-01T00:00:00.000Z",
}

FIXTURE_THIN_POOLS: List[Dict[str, Any]] = [
    {
        "chain": "base",
        "dex": "uniswapV3",
        "poolType": "v3",
        "poolAddress": "0x9c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d",
        "tokenSymbol": "DEGEN",
        "quoteSymbol": "WETH",
        "fee": 3000,
        "tickSpacing": 60,
        "priceQuotePerToken": 0.000012,
        "liquidityWeth": 0.35,
        "tvlWethEstimate": 0.35,
    },
]

FIXTURE_BLOCKED_HONEYPOT: Dict[str, Any] = {
    "chain": "base",
    "tokenAddress": "0x2222222222222222222222222222222222222222",
    "symbol": "SCAM",
    "decimals": 18,
    "safe": False,
    "recommendation": "BLOCK",
    "riskScore": 92,
    "warnings": ["BLACKLIST: owner can block transfers for specific addresses"],
    "errors": ["Honeypot: the transfer simulation reverted for the buyer"],
    "checks": [
        {"id": "honeypot", "status": "fail", "detail": "Transfer simulation reverted for the buyer"},
        {"id": "blacklist", "status": "fail", "detail": "Owner-controlled blacklist in the transfer path"},
    ],
    "validatedAt": "2026-01-01T00:00:00.000Z",
}

#: scenario → (honeypot row, pool rows). `blocked` has no pools: the scan is skipped.
DRY_RUN_FIXTURES: Dict[str, Tuple[Dict[str, Any], List[Dict[str, Any]]]] = {
    "safe": (FIXTURE_SAFE_HONEYPOT, FIXTURE_SAFE_POOLS),
    "thin": (FIXTURE_THIN_HONEYPOT, FIXTURE_THIN_POOLS),
    "blocked": (FIXTURE_BLOCKED_HONEYPOT, []),
}


def dry_run(scenario: str, *, min_tvl_weth: float = DEFAULT_MIN_TVL_WETH) -> Dict[str, Any]:
    """Score a bundled fixture through `verdict_from` — no token, no network."""
    honeypot_row, pool_rows = DRY_RUN_FIXTURES[scenario]
    result = verdict_from(honeypot_row, pool_rows, min_tvl_weth=min_tvl_weth)
    result["runs"] = {"honeypot": "dry-run", "liquidity": "dry-run" if pool_rows else None}
    return result


GUARD_TOOL_DESCRIPTION = (
    "Pre-swap safety gate for one ERC-20 token: runs the honeypot/contract check and, when the "
    "token is not blocked, the DEX liquidity scan, then returns one verdict — SAFE (proceed), "
    "MONITOR (review) or BLOCK (avoid) — with reasons, the deepest pool and the Apify cost. "
    "Call it BEFORE recommending, simulating or signing any DEX swap. Chains: base, robinhood. "
    "Costs about $0.01-$0.02 on the caller's APIFY_TOKEN account. The result is heuristic "
    "telemetry from public on-chain data, never financial advice."
)

HONEYPOT_TOOL_DESCRIPTION = (
    "ERC-20 honeypot / rug-pull check for one token (contract analysis plus live on-chain reads: "
    "transfer logic, fees, blacklist, pause, upgradeability). Returns safe, recommendation "
    "(SAFE | MONITOR | BLOCK | INVALID_INPUT), riskScore, warnings and a per-check table. "
    "Chains: base, robinhood. Costs $0.01 per validated token on the APIFY_TOKEN account. "
    "Not financial advice."
)

POOLS_TOOL_DESCRIPTION = (
    "DEX liquidity-depth scan for one token on Base or Robinhood: every pool with its WETH-"
    "denominated TVL, price and fee tier. Use it to size a swap or to prove a token really has "
    "liquidity. Costs $0.002 per returned pool row on the APIFY_TOKEN account (filtered-out "
    "pools are free). Values are a snapshot at scan time."
)


def build_langchain_tools() -> List[Any]:
    """Build the three LangChain tools an agent can call.

    `langchain-core` is imported here, so importing this module (and `--dry-run`)
    never needs it. Each tool returns compact JSON — the same shape the CLI prints.
    """
    try:
        from langchain_core.tools import StructuredTool
    except ImportError as error:  # pragma: no cover - depends on the environment
        raise MissingTokenError("pip install langchain-core to build the LangChain tools") from error

    def guard(token: str, chain: str = DEFAULT_CHAIN, min_tvl_weth: float = DEFAULT_MIN_TVL_WETH) -> str:
        """Pre-swap safety gate: honeypot verdict plus DEX liquidity depth in one call."""
        result = pre_swap_guard(token, chain, min_tvl_weth=float(min_tvl_weth))
        return json.dumps(result, ensure_ascii=False)

    def honeypot(token: str, chain: str = DEFAULT_CHAIN, wallet_address: Optional[str] = None) -> str:
        """ERC-20 honeypot check for one token; reports blacklisting of `wallet_address` when given."""
        return json.dumps(
            check_token_honeypot(token, chain, wallet_address=wallet_address),
            ensure_ascii=False,
        )

    def pools(token: str, chain: str = DEFAULT_CHAIN, max_pools: int = DEFAULT_MAX_POOLS) -> str:
        """DEX liquidity depth for one token: TVL in WETH per pool."""
        return json.dumps(
            scan_liquidity_pools(token, chain, max_pools=int(max_pools)),
            ensure_ascii=False,
        )

    return [
        StructuredTool.from_function(func=guard, name="pre_swap_guard", description=GUARD_TOOL_DESCRIPTION),
        StructuredTool.from_function(
            func=honeypot, name="check_token_honeypot", description=HONEYPOT_TOOL_DESCRIPTION
        ),
        StructuredTool.from_function(
            func=pools, name="scan_liquidity_pools", description=POOLS_TOOL_DESCRIPTION
        ),
    ]


def narrate(result: Dict[str, Any], model: Optional[str] = None) -> str:
    """Explain a verdict in plain language. Needs `langchain-openai` + `OPENAI_API_KEY`."""
    try:
        from langchain_core.prompts import ChatPromptTemplate
        from langchain_openai import ChatOpenAI
    except ImportError as error:  # pragma: no cover - depends on the environment
        raise MissingTokenError("pip install langchain-openai langchain-core to use --llm") from error

    prompt = ChatPromptTemplate.from_messages(
        [
            (
                "system",
                "You explain a pre-swap token safety verdict to a trader in under 80 words. "
                "Quote only numbers that appear in the JSON. State the verdict, the main reason "
                "and the cost. Never tell the user to buy or sell, and repeat that the data is "
                "heuristic telemetry and not financial advice.",
            ),
            ("human", "{verdict}"),
        ]
    )
    llm = ChatOpenAI(model=model or os.environ.get("OPENAI_MODEL", "gpt-4o-mini"), temperature=0)
    return str((prompt | llm).invoke({"verdict": json.dumps(result, ensure_ascii=False)}).content)


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Pre-swap safety gate for ERC-20 tokens, backed by SyncEdge Apify Actors.",
    )
    parser.add_argument("--token", help="ERC-20 address, optionally chain-prefixed (base:0x…)")
    parser.add_argument("--chain", default=DEFAULT_CHAIN, choices=["base", "robinhood"])
    parser.add_argument(
        "--min-tvl-weth",
        type=float,
        default=DEFAULT_MIN_TVL_WETH,
        help=f"deepest pool must hold this much WETH of TVL to pass (default {DEFAULT_MIN_TVL_WETH:g})",
    )
    parser.add_argument(
        "--max-pools",
        type=int,
        default=DEFAULT_MAX_POOLS,
        help=f"pool rows to buy from the scanner (default {DEFAULT_MAX_POOLS}, $0.002 each)",
    )
    parser.add_argument("--wallet", help="wallet that will swap; adds a blacklist check for it")
    parser.add_argument(
        "--dry-run",
        choices=sorted(DRY_RUN_FIXTURES),
        help="score a bundled fixture instead of calling Apify (no token, no network)",
    )
    parser.add_argument("--json", action="store_true", help="print the verdict as JSON")
    parser.add_argument("--llm", action="store_true", help="add an LLM explanation (needs OPENAI_API_KEY)")
    parser.add_argument(
        "--fail-on-block",
        action="store_true",
        help="exit with code 2 when the verdict is BLOCK (for scripts and CI)",
    )
    return parser


def main(argv: Optional[List[str]] = None) -> int:
    args = _build_parser().parse_args(argv)
    try:
        if args.dry_run:
            result = dry_run(args.dry_run, min_tvl_weth=args.min_tvl_weth)
        elif args.token:
            result = pre_swap_guard(
                args.token,
                args.chain,
                min_tvl_weth=args.min_tvl_weth,
                max_pools=args.max_pools,
                wallet_address=args.wallet,
            )
        else:
            print("error: pass --token <address> or --dry-run <scenario>", file=sys.stderr)
            return 2
    except (MissingTokenError, ActorRunError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 1
    except Exception as error:  # apify-client raises its own error types
        print(f"error: {type(error).__name__}: {error}", file=sys.stderr)
        return 1

    if args.json:
        print(json.dumps(result, indent=2, ensure_ascii=False))
    else:
        print(format_verdict(result))
    if args.llm:
        try:
            print()
            print(narrate(result))
        except Exception as error:
            print(f"error: LLM narration failed: {error}", file=sys.stderr)
    if args.fail_on_block and result.get("verdict") == "BLOCK":
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
