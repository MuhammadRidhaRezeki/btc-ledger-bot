// BaseDip: a BTC Ledger (agent-fun/btc-ledger/v1) bot.
//
// The idea, in one line: buy the base, then hold the rally. The window is
// 288 fifteen-minute candles. On the practice window the three assets chop
// in a narrow range for most of it and then run together in the last half
// day. Every 15-minute mean-reversion, momentum-rotation and trailing-stop
// system I tried on that window lost to the 0.3% fee per trade — the chop
// is noise, and the fee eats it. So this bot does not chase the chop at
// all: it waits for a flat base, buys each asset at its base low, and then
// simply holds to the end. Two filled trades, no exits, no churn.
//
// Entry, per asset, from the closes it has already seen (never the current
// candle's future, never any other asset's future):
//   - the last 64 closes are flat: the 64-close return is within +/-1.5%.
//     Before 65 closes exist the return is unknown, which counts as flat.
//   - the current close is within 0.75% of the lowest of those 64 closes:
//     close enough to be the low, without waiting for a near-exact retest
//     that may only arrive after the price has drifted up.
//   - or, as a backstop, step 160 arrives (about 40 hours in) and the
//     asset is still unbought, so the bot never sits in cash all window.
//
// Weights: ETH 65%, RAY 35% of total holdings. ETH is the anchor — on the
// practice window it has the best risk-adjusted profile (highest gain per
// unit of drawdown). RAY is the kicker — it gains the most in the rally
// but draws down the deepest, so it gets the smaller weight. SOL is never
// bought: lowest gain and a deep drawdown on the practice window. A buy's
// size is capped by the BTC actually on hand, so a buy the replay would
// reject for insufficient BTC is never sent.
//
// What it never does: sell. Every exit rule I tested — take-profit on
// overbought readings, trailing stops, late-window profit-taking — scored
// below holding, because the rally is steady and every pullback in it is
// small; selling banks a fee and a mistimed re-entry. The final positions
// are closed by the replay's own end-of-window sale.
//
// Bookkeeping, exact, in BigInt (the same integer rules the replay uses):
//   - BTC is counted in pBTC, quantities in 10^-12 units, prices in pBTC.
//   - A buy decided on a line fills at the open of that asset's next
//     candle, so the bot settles its one outstanding order when that
//     asset's next line arrives (same close time + 15 minutes) and only
//     then. An order whose asset has no candle at the next step was
//     rejected, and the bot clears it without changing any balance.
//   - At most one order is ever outstanding, so the BTC balance the bot
//     uses for sizing is always exact — no buy is ever sent that the
//     replay would reject, and no sell is ever sent for a position it
//     does not hold (it never sells at all).
//   - Total holdings E is the BTC balance plus every position at its
//     latest close, with no fee, exactly as the rules define it.
//
// Deterministic: no randomness, no clock, no network, no file reads. The
// same lines in give the same decisions out, twice in a row.
//
// The protocol (agent-fun/btc-ledger/v1), one JSON object per line each
// way, nothing else on either stream:
//   - In: {"asset":"ETH","t":<close, ms since the epoch>,"open":"…",
//     "high":"…","low":"…","close":"…","volume":"0"} — prices are decimal
//     integer strings in pBTC per whole unit; volume is always "0".
//   - Out: {"action":"hold"} | {"action":"buy","pct":N} — N a whole
//     number from 20 to 100. Any other answer counts as a hold.
//   - Read lines until end of input, then exit.
//
// Laid out like an entrant's repository: the grader runs `node /bot/main.ts`
// with this directory mounted at /bot. One file, no import, erasable
// TypeScript (node 22 runs it as it is). Lines are split on "\n" alone,
// never on a lone "\r"; every line read is answered, an empty one or one
// it cannot read with a hold.

const STEP_MS = 15 * 60_000;
const PBTC = 1_000_000_000_000n;
const START_PBTC = PBTC;
const FEE_NUM = 9970n;
const FEE_DEN = 10_000n;
const HOLD = { action: 'hold' } as const;

/** Flat-base window: 64 closes = 16 hours. Backstop step: about 40 hours in. */
const BASE_N = 64;
const BASE_FLAT_PCT = 1.5;
const BASE_NEAR_LOW_PCT = 0.75;
const BACKSTOP_STEP = 160;

/** Target weight of total holdings per asset, in percent. SOL is 0: never bought. */
const WEIGHT: Record<string, number> = { ETH: 65, RAY: 35 };

const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;
const value = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;

interface Pending {
  asset: string;
  side: 'buy' | 'sell';
  /** A buy's spend in pBTC, or a sell's quantity. */
  amount: bigint;
  t: number;
}

interface AssetState {
  /** Closes already seen for this asset, oldest first, current line not yet pushed. */
  closes: bigint[];
  qty: bigint;
  bought: boolean;
}

const states = new Map<string, AssetState>();
let btc = START_PBTC;
const latest = new Map<string, bigint>();
let pending: Pending | null = null;
let t0: number | null = null;

/** Total holdings: the BTC balance plus every position at its latest close, no fee. */
function equity(): bigint {
  let e = btc;
  for (const [a, s] of states) {
    if (s.qty > 0n) e += value(s.qty, latest.get(a)!);
  }
  return e;
}

/** The 64-close return in percent, or null while fewer than 65 closes exist. */
function baseReturn(closes: bigint[]): number | null {
  if (closes.length <= BASE_N) return null;
  const last = closes[closes.length - 1]!;
  const prev = closes[closes.length - 1 - BASE_N]!;
  return Number((last * 10_000n) / prev) / 100 - 100;
}

function lowestOf(closes: bigint[], n: number): bigint {
  let lo: bigint | null = null;
  for (let i = closes.length - n; i < closes.length; i++) {
    const c = closes[i]!;
    if (lo === null || c < lo) lo = c;
  }
  return lo!;
}

/**
 * The decision for one candle line. A line it cannot read (never sent by
 * the replay: not JSON, a price that is not a U64 decimal of at most 20
 * digits) is answered hold, so it stays in lockstep whatever comes.
 */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tNum = t as number;
  if (t0 === null) t0 = tNum;
  let st = states.get(asset);
  if (st === undefined) states.set(asset, (st = { closes: [], qty: 0n, bought: false }));

  // Settle this asset's outstanding order: it filled at this candle's open
  // only when this is the very next step; otherwise it was rejected and
  // nothing changed. Either way the order is no longer outstanding.
  if (pending !== null && pending.asset === asset) {
    if (tNum === pending.t + STEP_MS) {
      if (pending.side === 'buy') {
        const q = (afterFee(pending.amount) * PBTC) / BigInt(open);
        if (q > 0n) {
          btc -= pending.amount;
          st.qty += q;
        }
      } else {
        const gross = value(pending.amount, BigInt(open));
        btc += afterFee(gross);
        st.qty -= pending.amount;
      }
    }
    pending = null;
  }
  latest.set(asset, BigInt(close));

  let ans: object = HOLD;
  // Decide only while nothing is outstanding: then the BTC balance used
  // for sizing is exact, and no buy can be rejected for insufficient BTC.
  if (pending === null) {
    const weight = WEIGHT[asset] ?? 0;
    if (weight > 0 && !st.bought && st.closes.length >= BASE_N) {
      const lo = lowestOf(st.closes, BASE_N);
      const r = baseReturn(st.closes);
      const flat = r === null || (r > -BASE_FLAT_PCT && r < BASE_FLAT_PCT);
      const nearLow = Number(BigInt(close)) < Number(lo) * (1 + BASE_NEAR_LOW_PCT / 100);
      const step = Math.round((tNum - t0) / STEP_MS);
      if ((flat && nearLow) || step >= BACKSTOP_STEP) {
        const e = equity();
        let pct = Math.min(weight, Number((btc * 100n) / e));
        if (pct >= 20) {
          const spend = (e * BigInt(pct)) / 100n;
          if (spend <= btc && spend > 0n) {
            pending = { asset, side: 'buy', amount: spend, t: tNum };
            st.bought = true;
            ans = { action: 'buy', pct };
          }
        }
      }
    }
  }

  st.closes.push(BigInt(close));
  return ans;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r"
 * stays inside its line (the replay never sends one), an empty line is a
 * line, and a last line with no newline is yielded too. Each is answered
 * before the next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
