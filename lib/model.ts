// Token Radar, radar-7 — the scoring model.
//
// One sealed DefiLlama snapshot in, one ranked board of pre-token protocols
// out. The whole ranking is a pure function of the snapshot bytes: no fetch,
// no name-based special cases, and two runs on the same input write the same
// output byte for byte.
//
// The model is run as an experiment, in stages the dashboard can name:
//
//   compsOf       the protocols allowed to price the curve — stand-alone
//                 launches that already trade. A cap owned by a parent
//                 protocol or a venue says nothing about a fresh launch,
//                 so bridges, liquid-staking products, exchange tokens and
//                 versioned pools never enter the fit.
//   sizeCurve     least squares of log10(market-cap / TVL) on log10(TVL)
//                 over the comps, ratios winsorised. Bigger protocols trade
//                 at smaller multiples; the curve prices that, a flat
//                 median cannot.
//   heldOutSuite  every candidate value term is priced four ways before it
//                 may touch the board: leave-one-out, walk-forward by
//                 listing date, five-fold dealt by size, and five-fold
//                 dealt inside TVL bands. A term is kept only when it
//                 lowers BOTH selection misses (leave-one-out and
//                 walk-forward) by at least 1%; the two fold checks are
//                 reported for the final model and never select. A placebo
//                 control — another comp's growth — runs last and must
//                 not help.
//   conformal     the printed uncertainty is calibrated per size band, not
//                 globally: split-conformal half-widths from the held-out
//                 residuals of each TVL tertile, with the finite-sample
//                 correction, so a small protocol's range is priced by
//                 small protocols' errors and a large one's by large
//                 protocols' errors. Coverage is then measured held-out
//                 (leave-one-out and walk-forward) and printed per band.
//   oddsModel     a Weibull time-to-record fit on the dated peers. The odds
//                 printed for a protocol that records no token are forward
//                 odds — P(records within 24 months | not yet) — which fall
//                 as the no-token run lengthens. Implied value is launch
//                 value times those odds.
//   farmVerdict   every row is costed on its own chain: the plan's
//                 transactions are priced at that chain's stated gas cost,
//                 the drop is shared in proportion to the ticket's slice
//                 of TVL, and FARM / THIN / SKIP follow from the net per
//                 hour against a stated bar.
//
// The board ranks every rankable pre-token protocol (198 here: 40 watchlist,
// 138 early below the $50M floor, 20 off-list at or above it). The ledger
// puts each of the 758 snapshot protocols in exactly one group.

export interface SnapshotProtocol {
  slug: string;
  name: string;
  tvl_usd: number;
  category: string | null;
  chains: string[];
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  watchlist: string[];
  protocols: SnapshotProtocol[];
}

export interface ModelConstants {
  winsor_low: number;
  winsor_high: number;
  keep_threshold_pct: number;
  walk_forward_frac: number;
  cat_prior: number;
  cat_min_members: number;
  growth_floor: number;
  growth_cap: number;
  odds_horizon_years: number;
  odds_folds: number;
  odds_min: number;
  odds_max: number;
  bootstrap_refits: number;
  range_low: number;
  range_high: number;
  range_outer_low: number;
  range_outer_high: number;
  conformal_alpha: number;
  ticket_usd: number;
  drop_share_pct: number;
  gas_pct: number;
  plan_txs: number;
  chain_gas_usd: Record<string, number>;
  chain_gas_default_usd: number;
  capital_rate_pct: number;
  hold_days: number;
  work_hours: number;
  farm_bar_per_hour: number;
}

/**
 * Stated gas cost of one ordinary transaction, by chain, in dollars. These
 * are the model's assumptions, printed on the page — a farm on Ethereum is
 * not costed like a farm on Solana. Chains the table does not name take the
 * default. The plan's transaction count (plan_txs) is the setup deposits,
 * one action a week over the hold, and the two-step exit.
 */
export const MODEL: ModelConstants = {
  winsor_low: 0.005,
  winsor_high: 5,
  keep_threshold_pct: 1,
  walk_forward_frac: 0.6,
  cat_prior: 6,
  cat_min_members: 5,
  growth_floor: -90,
  growth_cap: 900,
  odds_horizon_years: 2,
  odds_folds: 10,
  odds_min: 0.005,
  odds_max: 0.95,
  bootstrap_refits: 200,
  range_low: 0.25,
  range_high: 0.75,
  range_outer_low: 0.1,
  range_outer_high: 0.9,
  conformal_alpha: 0.2,
  ticket_usd: 5000,
  drop_share_pct: 7,
  gas_pct: 0.001,
  plan_txs: 17,
  chain_gas_usd: {
    Ethereum: 6.0,
    Arbitrum: 0.25,
    Base: 0.2,
    Optimism: 0.2,
    Polygon: 0.03,
    Binance: 0.2,
    Avalanche: 0.35,
    Solana: 0.01,
    Bitcoin: 1.5,
    'Hyperliquid L1': 0.05,
    Monad: 0.05,
    Tron: 0.6,
    Linea: 0.25,
    Plasma: 0.1,
    Sonic: 0.05,
    Sui: 0.02,
    Ripple: 0.05,
    Mantle: 0.1,
    Fantom: 0.05,
    Scroll: 0.25,
    Berachain: 0.1,
    xDai: 0.02,
    Arc: 0.1,
    Celo: 0.02,
    'Robinhood Chain': 0.1,
  },
  chain_gas_default_usd: 0.5,
  capital_rate_pct: 1.5,
  hold_days: 84,
  work_hours: 2.5,
  farm_bar_per_hour: 25,
};

export const MODEL_VERSION = 'radar-7';

export interface SizeFit {
  members: number;
  intercept: number;
  slope: number;
}

export interface TermResult {
  term: string;
  label: string;
  loo_miss: number;
  walk_forward_miss: number;
  kept: boolean;
  control: boolean;
}

/** One TVL band's conformal calibration, as the dashboard prints it. */
export interface ConformalBand {
  band: string;
  tvl_low_usd: number;
  tvl_high_usd: number;
  comps: number;
  half_width_log10: number;
  half_width_factor: number;
  coverage_loo: number;
  coverage_walk_forward: number;
  walk_forward_comps: number;
}

export interface ValueEvidence {
  members: number;
  dated_members: number;
  walk_forward_train: number;
  walk_forward_test: number;
  flat_loo_miss: number;
  flat_walk_forward_miss: number;
  base_loo_miss: number;
  base_walk_forward_miss: number;
  final_loo_miss: number;
  final_walk_forward_miss: number;
  final_five_fold_miss: number;
  final_band_fold_miss: number;
  base_within_3x_loo: number;
  base_within_3x_walk_forward: number;
  level_factor: number;
  level_applied: boolean;
  level_loo_before: number;
  level_loo_after: number;
  level_median_signed_log_error: number;
  terms: TermResult[];
  kept_terms: string[];
  coefficients: { name: string; value: number; se: number }[];
  range_p25: number;
  range_p75: number;
  range_p10: number;
  range_p90: number;
  coverage_p25_p75_loo: number;
  coverage_p10_p90_loo: number;
  coverage_p25_p75_walk_forward: number;
  coverage_p10_p90_walk_forward: number;
  conformal_stated: number;
  conformal_global_half_width: number;
  conformal_global_coverage_loo: number;
  conformal_global_coverage_walk_forward: number;
  conformal_bands: ConformalBand[];
}

export interface OddsTermResult {
  term: string;
  label: string;
  brier_ten_fold: number;
  brier_walk_forward: number;
  kept: boolean;
}

export interface OddsPeerSetTest {
  adopted: 'full' | 'stand-alone';
  full_peers: number;
  full_token_peers: number;
  full_brier_ten_fold: number;
  full_brier_walk_forward: number;
  restricted_peers: number;
  restricted_token_peers: number;
  restricted_brier_ten_fold: number;
  restricted_brier_walk_forward: number;
  note: string;
}

export interface OddsEvidence {
  peers: number;
  token_peers: number;
  base_rate: number;
  base_brier_ten_fold: number;
  base_brier_walk_forward: number;
  age_only_brier_ten_fold: number;
  age_only_brier_walk_forward: number;
  brier_ten_fold: number;
  brier_walk_forward: number;
  walk_forward_train: number;
  walk_forward_test: number;
  peer_set: 'full' | 'stand-alone';
  peer_set_note: string;
  peer_set_test: OddsPeerSetTest;
  called_right_ten_fold_pct: number;
  weibull_shape: number;
  weibull_scale_years: number;
  age_bands: { band: string; peers: number; token_rate: number; forward_odds: number }[];
  terms: OddsTermResult[];
  kept_terms: string[];
  coefficients: { name: string; value: number }[];
  odds_median: number;
  odds_p75: number;
  odds_max: number;
}

export interface LedgerGroup {
  key: string;
  label: string;
  count: number;
}

export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  implied_value_usd: number;
  tvl_usd: number;
  category: string | null;
  chains: string[];
  change_7d: number | null;
  age_days: number | null;
  token_status: 'pre-token';
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  model: {
    launch_value_usd: number;
    token_odds: number;
    odds_age_known: boolean;
    size_base: number;
    cat_factor: number | null;
    comp_members: number;
    level_factor: number;
    range_p25_usd: number;
    range_p75_usd: number;
    range_p10_usd: number;
    range_p90_usd: number;
    conformal_low_usd: number;
    conformal_high_usd: number;
    conformal_band: string;
    rank_best: number;
    rank_worst: number;
    age_days: number | null;
    growth_pct: number | null;
  };
  farm: {
    ticket_usd: number;
    hold_days: number;
    chain: string;
    gas_per_tx_usd: number;
    plan_txs: number;
    gas_total_usd: number;
    expected_drop_usd: number;
    fees_usd: number;
    capital_charge_usd: number;
    hours: number;
    net_usd: number;
    net_per_hour_usd: number;
    break_even_usd: number;
    verdict: 'FARM' | 'THIN' | 'SKIP';
  };
  farm_steps: string[];
}

export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  implied_value_usd: number;
  tvl_usd: number;
  category: string | null;
  chains: string[];
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  age_days: number | null;
  tier: 'watchlist' | 'early' | 'off-list';
  launch_value_usd: number;
  token_odds: number;
  odds_age_known: boolean;
  size_base: number;
  cat_factor: number | null;
  comp_members: number;
  level_factor: number;
  range_p25_usd: number;
  range_p75_usd: number;
  range_p10_usd: number;
  range_p90_usd: number;
  conformal_low_usd: number;
  conformal_high_usd: number;
  conformal_band: string;
  rank_best: number;
  rank_worst: number;
  ticket_usd: number;
  hold_days: number;
  gas_per_tx_usd: number;
  expected_drop_usd: number;
  fees_usd: number;
  capital_charge_usd: number;
  hours: number;
  net_usd: number;
  net_per_hour_usd: number;
  break_even_usd: number;
  verdict: 'FARM' | 'THIN' | 'SKIP';
  plan_type: string;
  farm_steps: string[];
}

export interface CompPoint {
  slug: string;
  name: string;
  tvl_usd: number;
  mcap_usd: number;
  category: string | null;
}

export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model: ModelConstants;
  model_version: string;
  watchlist_size: number;
  board_size: number;
  early_size: number;
  offlist_size: number;
  comp_size: number;
  checksum: string;
  size_fit: SizeFit;
  value: ValueEvidence;
  odds: OddsEvidence;
  ledger: LedgerGroup[];
  verdict_counts: { FARM: number; THIN: number; SKIP: number };
  watchlist: string[];
  rows: RadarRow[];
  comps: CompPoint[];
}

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function clampTo(value: number, low: number, high: number): number {
  return value < low ? low : value > high ? high : value;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function quantile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const at = (sorted.length - 1) * p;
  const lo = Math.floor(at);
  const hi = Math.ceil(at);
  return lo === hi ? sorted[lo]! : sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (at - lo);
}

export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const start = Date.parse(`${asOf}T00:00:00Z`);
  const listed = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(listed)) return null;
  return Math.max(0, Math.floor((start - listed) / DAY_MS));
}

export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

export function hasTokenRecord(p: SnapshotProtocol): boolean {
  return p.mcap_usd !== null || p.gecko_id !== null || p.symbol !== null;
}

const VERSIONED_NAME = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
const DERIVATIVE_CATEGORIES = new Set([
  'Bridge',
  'Canonical Bridge',
  'Liquid Staking',
  'Liquid Restaking',
  'Restaked BTC',
  'CEX',
]);
const EXCHANGE_PREFIX = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/i;

/**
 * A launch of its own: not a derivative category, not a versioned pool, not
 * a wrapped/staked product, not named for an exchange. The same screen the
 * house watchlist uses, minus the floor and the token test; it decides both
 * the comp set and what the board may rank.
 */
export function isStandAlone(p: SnapshotProtocol): boolean {
  if (p.category !== null && DERIVATIVE_CATEGORIES.has(p.category)) return false;
  if (VERSIONED_NAME.test(p.name)) return false;
  if (WRAPPED_WORD.test(p.name)) return false;
  return !EXCHANGE_PREFIX.test(p.name);
}

export function isRankable(p: SnapshotProtocol): boolean {
  return isPreToken(p) && p.category !== null && isStandAlone(p);
}

function compRatio(p: SnapshotProtocol, model: ModelConstants): number | null {
  if (p.mcap_usd === null || p.mcap_usd <= 0 || p.tvl_usd <= 0) return null;
  return clampTo(p.mcap_usd / p.tvl_usd, model.winsor_low, model.winsor_high);
}

export function isComp(p: SnapshotProtocol, model: ModelConstants = MODEL): boolean {
  return compRatio(p, model) !== null && isStandAlone(p);
}

// ------------------------------------------------------------------ linear algebra

function leastSquaresLine(points: { x: number; y: number }[]): { intercept: number; slope: number } {
  const n = points.length;
  const meanX = points.reduce((s, p) => s + p.x, 0) / n;
  const meanY = points.reduce((s, p) => s + p.y, 0) / n;
  let cov = 0;
  let varX = 0;
  for (const p of points) {
    cov += (p.x - meanX) * (p.y - meanY);
    varX += (p.x - meanX) * (p.x - meanX);
  }
  const slope = varX === 0 ? 0 : cov / varX;
  return { intercept: meanY - slope * meanX, slope };
}

function solveLinear(matrix: number[][], rhs: number[]): number[] {
  const n = rhs.length;
  const m = matrix.map((row, i) => [...row, rhs[i]!]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(m[r]![col]!) > Math.abs(m[piv]![col]!)) piv = r;
    const swap = m[col]!;
    m[col] = m[piv]!;
    m[piv] = swap;
    const d = m[col]![col]! || 1e-12;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = m[r]![col]! / d;
      for (let j = col; j <= n; j++) m[r]![j]! -= f * m[col]![j]!;
    }
  }
  return m.map((row, i) => row[n]! / (row[i]! || 1e-12));
}

function olsFit(design: number[][], y: number[]): number[] {
  const k = design[0]!.length;
  const a: number[][] = Array.from({ length: k }, () => Array(k).fill(0));
  const b: number[] = Array(k).fill(0);
  design.forEach((row, i) => {
    for (let x = 0; x < k; x++) {
      b[x] += row[x]! * y[i]!;
      for (let c = 0; c < k; c++) a[x]![c]! += row[x]! * row[c]!;
    }
  });
  return solveLinear(a, b);
}

// ------------------------------------------------------------------ comps + size curve

function compsOf(snapshot: Snapshot, model: ModelConstants): SnapshotProtocol[] {
  return snapshot.protocols.filter((p) => isComp(p, model));
}

export function fitSizeCurve(protocols: SnapshotProtocol[], model: ModelConstants = MODEL): SizeFit {
  const pts: { x: number; y: number }[] = [];
  for (const p of protocols) {
    const r = compRatio(p, model);
    if (r !== null) pts.push({ x: Math.log10(p.tvl_usd), y: Math.log10(r) });
  }
  if (pts.length < 10) return { intercept: Math.log10(0.2), slope: 0, members: pts.length };
  const line = leastSquaresLine(pts);
  return { intercept: round4(line.intercept), slope: round4(line.slope), members: pts.length };
}

export function sizeBaseFor(tvlUsd: number, fit: SizeFit): number {
  if (tvlUsd <= 0 || Number.isNaN(tvlUsd)) return 0.2;
  return Math.pow(10, fit.intercept + fit.slope * Math.log10(tvlUsd));
}

// ------------------------------------------------------------------ candidate value terms

export interface TermContext {
  cat: Map<string, number>;
  placeboGrowth: Map<string, number>;
  medianAgeYears: number;
}

export interface TermSpec {
  key: string;
  label: string;
  control: boolean;
  feature: (p: SnapshotProtocol, asOf: string, ctx: TermContext) => number;
}

function categoryEffects(train: SnapshotProtocol[], fit: SizeFit, model: ModelConstants): Map<string, number> {
  const byCat = new Map<string, number[]>();
  for (const p of train) {
    const r = compRatio(p, model);
    if (r === null || p.category === null) continue;
    const list = byCat.get(p.category) ?? [];
    list.push(Math.log10(r) - (fit.intercept + fit.slope * Math.log10(p.tvl_usd)));
    byCat.set(p.category, list);
  }
  const out = new Map<string, number>();
  for (const [category, residuals] of byCat) {
    out.set(
      category,
      residuals.length < model.cat_min_members
        ? 0
        : (residuals.length * median(residuals)) / (residuals.length + model.cat_prior),
    );
  }
  return out;
}

function growthFeature(p: SnapshotProtocol, model: ModelConstants): number {
  if (p.change_7d === null || !Number.isFinite(p.change_7d)) return 0;
  return Math.tanh(clampTo(p.change_7d, model.growth_floor, model.growth_cap) / 100);
}

/**
 * Placebo control: each comp's placebo feature is the 7-day growth of the
 * comp half the slug-ordered list away — a genuine snapshot number carrying
 * no information about this protocol's cap. The halfway offset keeps slug
 * neighbours (often one family) from leaking correlation into the control.
 */
function placeboGrowthMap(comps: SnapshotProtocol[], model: ModelConstants): Map<string, number> {
  const ordered = [...comps].sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const offset = Math.floor(ordered.length / 2);
  const out = new Map<string, number>();
  ordered.forEach((p, i) => out.set(p.slug, growthFeature(ordered[(i + offset) % ordered.length]!, model)));
  return out;
}

export function termSpecs(model: ModelConstants = MODEL): TermSpec[] {
  return [
    {
      key: 'cat',
      label: 'category effect, ridge ' + model.cat_prior,
      control: false,
      feature: (p, _asOf, ctx) => (p.category === null ? 0 : ctx.cat.get(p.category) ?? 0),
    },
    {
      key: 'growth',
      label: '7-day TVL growth',
      control: false,
      feature: (p) => growthFeature(p, model),
    },
    {
      key: 'age',
      label: 'age, years listed',
      control: false,
      feature: (p, asOf, ctx) => {
        const days = ageDays(asOf, p.listed_at);
        return days === null ? ctx.medianAgeYears : days / 365;
      },
    },
    {
      key: 'logCh',
      label: 'chain count, log',
      control: false,
      feature: (p) => Math.log10(Math.max(1, p.chains.length)),
    },
    {
      key: 'tvlPerChain',
      label: 'TVL per chain, log',
      control: false,
      feature: (p) => Math.log10(p.tvl_usd / Math.max(1, p.chains.length)),
    },
    {
      key: 'logTvl2',
      label: 'log-TVL squared, curvature',
      control: false,
      feature: (p) => {
        const x = Math.log10(p.tvl_usd);
        return x * x;
      },
    },
    {
      key: 'placebo',
      label: 'control: growth of another row',
      control: true,
      feature: (p, _asOf, ctx) => ctx.placeboGrowth.get(p.slug) ?? 0,
    },
  ];
}

function designRow(p: SnapshotProtocol, asOf: string, ctx: TermContext, keys: string[], specs: TermSpec[]): number[] {
  const row: number[] = [1, Math.log10(p.tvl_usd)];
  for (const key of keys) row.push(specs.find((s) => s.key === key)!.feature(p, asOf, ctx));
  return row;
}

interface FittedValue {
  beta: number[];
  keys: string[];
  fit: SizeFit;
  ctx: TermContext;
}

function fitValue(train: SnapshotProtocol[], asOf: string, keys: string[], specs: TermSpec[], model: ModelConstants, placebo: Map<string, number>): FittedValue {
  const fit = fitSizeCurve(train, model);
  const ages = train
    .map((p) => {
      const d = ageDays(asOf, p.listed_at);
      return d === null ? null : d / 365;
    })
    .filter((v): v is number => v !== null);
  const ctx: TermContext = {
    cat: categoryEffects(train, fit, model),
    placeboGrowth: placebo,
    medianAgeYears: ages.length === 0 ? 1 : median(ages),
  };
  const design = train.map((p) => designRow(p, asOf, ctx, keys, specs));
  const y = train.map((p) => Math.log10(compRatio(p, model)!));
  return { beta: olsFit(design, y), keys, fit, ctx };
}

function priceLaunch(p: SnapshotProtocol, asOf: string, fitted: FittedValue, specs: TermSpec[]): number {
  const row = designRow(p, asOf, fitted.ctx, fitted.keys, specs);
  const logRatio = row.reduce((sum, v, j) => sum + v * fitted.beta[j]!, 0);
  return Math.max(1, p.tvl_usd * Math.pow(10, logRatio));
}

function medianFactorError(preds: number[], actuals: number[]): number {
  return Math.pow(10, median(preds.map((pr, i) => Math.abs(Math.log10(pr / actuals[i]!)))));
}

function within3xCount(preds: number[], actuals: number[]): number {
  let n = 0;
  preds.forEach((pr, i) => {
    const r = pr / actuals[i]!;
    if (r > 1 / 3 && r < 3) n++;
  });
  return n;
}

interface HeldOut {
  preds: number[];
  actuals: number[];
  miss: number;
  within3: number;
}

function summarize(preds: number[], actuals: number[]): HeldOut {
  return { preds, actuals, miss: medianFactorError(preds, actuals), within3: within3xCount(preds, actuals) };
}

// ------------------------------------------------------------------ held-out suite

export function leaveOneOut(comps: SnapshotProtocol[], asOf: string, keys: string[], specs: TermSpec[], model: ModelConstants, placebo: Map<string, number>): HeldOut {
  const preds: number[] = [];
  const actuals: number[] = [];
  comps.forEach((held, i) => {
    const fitted = fitValue(comps.filter((_, j) => j !== i), asOf, keys, specs, model, placebo);
    preds.push(priceLaunch(held, asOf, fitted, specs));
    actuals.push(held.mcap_usd!);
  });
  return summarize(preds, actuals);
}

function byListingThenSlug(a: SnapshotProtocol, b: SnapshotProtocol): number {
  return a.listed_at! < b.listed_at! ? -1 : a.listed_at! > b.listed_at! ? 1 : a.slug < b.slug ? -1 : 1;
}

function walkForwardSplit(comps: SnapshotProtocol[], model: ModelConstants): { train: SnapshotProtocol[]; test: SnapshotProtocol[] } {
  const dated = comps.filter((p) => p.listed_at !== null).sort(byListingThenSlug);
  const cut = Math.floor(dated.length * model.walk_forward_frac);
  return { train: dated.slice(0, cut), test: dated.slice(cut) };
}

export function walkForward(comps: SnapshotProtocol[], asOf: string, keys: string[], specs: TermSpec[], model: ModelConstants, placebo: Map<string, number>): HeldOut & { trainN: number; testN: number; test: SnapshotProtocol[] } {
  const { train, test } = walkForwardSplit(comps, model);
  const fitted = fitValue(train, asOf, keys, specs, model, placebo);
  const held = summarize(test.map((p) => priceLaunch(p, asOf, fitted, specs)), test.map((p) => p.mcap_usd!));
  return { ...held, trainN: train.length, testN: test.length, test };
}

/** Five folds dealt round-robin over comps sorted by size. Reports only; never selects. */
export function fiveFoldBySize(comps: SnapshotProtocol[], asOf: string, keys: string[], specs: TermSpec[], model: ModelConstants, placebo: Map<string, number>): HeldOut {
  const ordered = [...comps].sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1));
  const preds: number[] = [];
  const actuals: number[] = [];
  for (let f = 0; f < 5; f++) {
    const fitted = fitValue(ordered.filter((_, i) => i % 5 !== f), asOf, keys, specs, model, placebo);
    for (const p of ordered.filter((_, i) => i % 5 === f)) {
      preds.push(priceLaunch(p, asOf, fitted, specs));
      actuals.push(p.mcap_usd!);
    }
  }
  return summarize(preds, actuals);
}

/**
 * TVL tertile bands of the comp set: the band edges are the comps' own
 * tertiles, so each band holds about a third of the evidence. Bands price
 * the conformal ranges and deal the fourth validation.
 */
export function tvlBands(comps: SnapshotProtocol[]): { low: number; high: number; label: string }[] {
  const tvls = comps.map((p) => p.tvl_usd).sort((a, b) => a - b);
  const e1 = tvls[Math.floor(tvls.length / 3)]!;
  const e2 = tvls[Math.floor((2 * tvls.length) / 3)]!;
  return [
    { low: 0, high: e1, label: 'small' },
    { low: e1, high: e2, label: 'mid' },
    { low: e2, high: Number.POSITIVE_INFINITY, label: 'large' },
  ];
}

export function bandOf(tvlUsd: number, bands: { low: number; high: number; label: string }[]): string {
  for (const band of bands) if (tvlUsd >= band.low && tvlUsd < band.high) return band.label;
  return bands[bands.length - 1]!.label;
}

/**
 * Fourth validation: five folds dealt round-robin INSIDE each TVL band, so
 * every fold holds small, mid and large comps in the comp set's own
 * proportions. A model that only prices one size well cannot hide here.
 * Reports only; never selects.
 */
export function fiveFoldByBand(comps: SnapshotProtocol[], asOf: string, keys: string[], specs: TermSpec[], model: ModelConstants, placebo: Map<string, number>): HeldOut {
  const bands = tvlBands(comps);
  const foldOf = new Map<string, number>();
  for (const band of bands) {
    comps
      .filter((p) => bandOf(p.tvl_usd, bands) === band.label)
      .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1))
      .forEach((p, i) => foldOf.set(p.slug, i % 5));
  }
  const preds: number[] = [];
  const actuals: number[] = [];
  for (let f = 0; f < 5; f++) {
    const fitted = fitValue(comps.filter((p) => foldOf.get(p.slug) !== f), asOf, keys, specs, model, placebo);
    for (const p of comps.filter((q) => foldOf.get(q.slug) === f)) {
      preds.push(priceLaunch(p, asOf, fitted, specs));
      actuals.push(p.mcap_usd!);
    }
  }
  return summarize(preds, actuals);
}

function flatMiss(train: SnapshotProtocol[], test: SnapshotProtocol[], model: ModelConstants): number {
  const med = median(train.map((p) => compRatio(p, model)!));
  return medianFactorError(test.map((p) => p.tvl_usd * med), test.map((p) => p.mcap_usd!));
}

// ------------------------------------------------------------------ term selection

export function selectValueTerms(comps: SnapshotProtocol[], asOf: string, specs: TermSpec[], model: ModelConstants, placebo: Map<string, number>): {
  terms: TermResult[];
  kept: string[];
  base: { loo: number; wf: number };
  flat: { loo: number; wf: number };
  wfN: { train: number; test: number };
} {
  const baseLoo = leaveOneOut(comps, asOf, [], specs, model, placebo);
  const baseWf = walkForward(comps, asOf, [], specs, model, placebo);
  const { train: wfTrain, test: wfTest } = walkForwardSplit(comps, model);
  const terms: TermResult[] = [];
  const kept: string[] = [];
  let curLoo = baseLoo;
  let curWf = baseWf;
  for (const spec of specs) {
    const trial = [...kept, spec.key];
    const loo = leaveOneOut(comps, asOf, trial, specs, model, placebo);
    const wf = walkForward(comps, asOf, trial, specs, model, placebo);
    const looGain = ((curLoo.miss - loo.miss) / curLoo.miss) * 100;
    const wfGain = ((curWf.miss - wf.miss) / curWf.miss) * 100;
    const keep = !spec.control && looGain >= model.keep_threshold_pct && wfGain >= model.keep_threshold_pct;
    if (keep) {
      kept.push(spec.key);
      curLoo = loo;
      curWf = wf;
    }
    terms.push({ term: spec.key, label: spec.label, loo_miss: round4(loo.miss), walk_forward_miss: round4(wf.miss), kept: keep, control: spec.control });
  }
  return {
    terms,
    kept,
    base: { loo: baseLoo.miss, wf: baseWf.miss },
    flat: { loo: flatMiss(comps, comps, model), wf: flatMiss(wfTrain, wfTest, model) },
    wfN: { train: baseWf.trainN, test: baseWf.testN },
  };
}

// ------------------------------------------------------------------ level, ranges, conformal

export function levelFromHeldOut(loo: HeldOut): { level: number; applied: boolean; before: number; after: number; medianSigned: number } {
  const signed = loo.preds.map((pr, i) => Math.log10(pr / loo.actuals[i]!));
  const med = median(signed);
  const level = Math.pow(10, -med);
  const after = medianFactorError(loo.preds.map((pr) => pr * level), loo.actuals);
  const applied = after < loo.miss;
  return { level: round4(applied ? level : 1), applied, before: round4(loo.miss), after: round4(after), medianSigned: round4(med) };
}

export function rangesFromHeldOut(loo: HeldOut, wf: HeldOut, model: ModelConstants): {
  p25: number; p75: number; p10: number; p90: number;
  cov2575Loo: number; cov1090Loo: number; cov2575Wf: number; cov1090Wf: number;
} {
  const residuals = loo.preds.map((pr, i) => Math.log10(loo.actuals[i]! / pr));
  const p25 = quantile(residuals, model.range_low);
  const p75 = quantile(residuals, model.range_high);
  const p10 = quantile(residuals, model.range_outer_low);
  const p90 = quantile(residuals, model.range_outer_high);
  const cover = (held: HeldOut, lo: number, hi: number): number => {
    let n = 0;
    held.preds.forEach((pr, i) => {
      const r = Math.log10(held.actuals[i]! / pr);
      if (r >= lo && r <= hi) n++;
    });
    return held.preds.length === 0 ? 0 : round4(n / held.preds.length);
  };
  return {
    p25: round4(p25), p75: round4(p75), p10: round4(p10), p90: round4(p90),
    cov2575Loo: cover(loo, p25, p75), cov1090Loo: cover(loo, p10, p90),
    cov2575Wf: cover(wf, p25, p75), cov1090Wf: cover(wf, p10, p90),
  };
}

/**
 * Split-conformal half-width: the ceil((n+1)(1-alpha))-th smallest absolute
 * residual — the finite-sample correction that makes the interval's
 * coverage honest at small n instead of asymptotic.
 */
export function conformalHalfWidth(absResiduals: number[], alpha: number): number {
  if (absResiduals.length === 0) return 0;
  const sorted = [...absResiduals].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.ceil((sorted.length + 1) * (1 - alpha)));
  return sorted[Math.max(0, rank - 1)]!;
}

/**
 * Per-band conformal calibration from the leave-one-out residuals of the
 * final model. Coverage is then measured two held-out ways: on the same
 * leave-one-out residuals (each residual was itself held out) and on the
 * walk-forward test comps, priced by the earlier-listed training set.
 */
export function conformalByBand(
  comps: SnapshotProtocol[],
  loo: HeldOut,
  wf: HeldOut & { test: SnapshotProtocol[] },
  model: ModelConstants,
): { bands: ConformalBand[]; globalHalfWidth: number; globalCovLoo: number; globalCovWf: number; edges: { low: number; high: number; label: string }[] } {
  const edges = tvlBands(comps);
  const absLoo = loo.preds.map((pr, i) => Math.abs(Math.log10(loo.actuals[i]! / pr)));
  const globalHalfWidth = conformalHalfWidth(absLoo, model.conformal_alpha);
  const covered = (abs: number[], hw: number): number => (abs.length === 0 ? 0 : round4(abs.filter((v) => v <= hw).length / abs.length));
  const absWf = wf.preds.map((pr, i) => Math.abs(Math.log10(wf.actuals[i]! / pr)));
  const bands: ConformalBand[] = edges.map((edge) => {
    const inBand = comps.map((p, i) => ({ p, i })).filter(({ p }) => bandOf(p.tvl_usd, edges) === edge.label);
    const bandAbs = inBand.map(({ i }) => absLoo[i]!);
    const hw = conformalHalfWidth(bandAbs, model.conformal_alpha);
    const wfInBand = wf.test.map((p, i) => ({ p, i })).filter(({ p }) => bandOf(p.tvl_usd, edges) === edge.label);
    const bandTvls = inBand.map(({ p }) => p.tvl_usd);
    return {
      band: edge.label,
      tvl_low_usd: bandTvls.length === 0 ? 0 : Math.min(...bandTvls),
      tvl_high_usd: bandTvls.length === 0 ? 0 : Math.max(...bandTvls),
      comps: inBand.length,
      half_width_log10: round4(hw),
      half_width_factor: round4(Math.pow(10, hw)),
      coverage_loo: covered(bandAbs, hw),
      coverage_walk_forward: covered(wfInBand.map(({ i }) => absWf[i]!), hw),
      walk_forward_comps: wfInBand.length,
    };
  });
  return {
    bands,
    globalHalfWidth: round4(globalHalfWidth),
    globalCovLoo: covered(absLoo, globalHalfWidth),
    globalCovWf: covered(absWf, globalHalfWidth),
    edges,
  };
}

// ------------------------------------------------------------------ bootstrap

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function bootstrapValueModel(comps: SnapshotProtocol[], asOf: string, keys: string[], specs: TermSpec[], model: ModelConstants, placebo: Map<string, number>): number[] {
  const rand = mulberry32(20261114);
  const width = keys.length + 2;
  const samples: number[][] = Array.from({ length: width }, () => []);
  for (let r = 0; r < model.bootstrap_refits; r++) {
    const sample: SnapshotProtocol[] = [];
    for (let i = 0; i < comps.length; i++) sample.push(comps[Math.floor(rand() * comps.length)]!);
    fitValue(sample, asOf, keys, specs, model, placebo).beta.forEach((v, j) => samples[j]!.push(v));
  }
  return samples.map((xs) => {
    const m = xs.reduce((s, v) => s + v, 0) / xs.length;
    return round4(Math.sqrt(xs.reduce((s, v) => s + (v - m) * (v - m), 0) / xs.length));
  });
}

// ------------------------------------------------------------------ token odds (Weibull)

function datedPeers(snapshot: Snapshot): SnapshotProtocol[] {
  return snapshot.protocols.filter((p) => p.listed_at !== null).sort(byListingThenSlug);
}

export interface OddsTermSpec {
  key: string;
  label: string;
  feature: (p: SnapshotProtocol, catShare: Map<string, number>) => number;
}

export function oddsTermSpecs(model: ModelConstants = MODEL): OddsTermSpec[] {
  return [
    { key: 'size', label: 'size, log TVL', feature: (p) => Math.log10(p.tvl_usd) },
    { key: 'growth', label: '7-day TVL growth', feature: (p) => growthFeature(p, model) },
    { key: 'cat', label: 'category token share, shrunk', feature: (p, catShare) => catShare.get(p.category ?? 'Other') ?? 0 },
    { key: 'logCh', label: 'chain count, log', feature: (p) => Math.log10(Math.max(1, p.chains.length)) },
  ];
}

function categoryTokenShare(train: SnapshotProtocol[]): { map: Map<string, number>; base: number } {
  const counts = new Map<string, { n: number; t: number }>();
  let n = 0;
  let t = 0;
  for (const p of train) {
    const e = counts.get(p.category ?? 'Other') ?? { n: 0, t: 0 };
    e.n++;
    if (hasTokenRecord(p)) e.t++;
    counts.set(p.category ?? 'Other', e);
    n++;
    if (hasTokenRecord(p)) t++;
  }
  const base = n === 0 ? 0 : t / n;
  const map = new Map<string, number>();
  for (const [c, e] of counts) map.set(c, (e.t + 6 * base) / (e.n + 6));
  return { map, base };
}

interface FittedOdds {
  beta: number[];
  logShape: number;
  means: number[];
  sds: number[];
  keys: string[];
  catShare: Map<string, number>;
  baseRate: number;
  medianAgeYears: number;
}

function peerAgeYears(p: SnapshotProtocol, asOf: string, fallbackYears: number): number {
  const days = ageDays(asOf, p.listed_at);
  return Math.max(days === null ? fallbackYears : days / 365, 1 / 365);
}

function oddsFeatures(p: SnapshotProtocol, fitted: FittedOdds, specs: OddsTermSpec[]): number[] {
  return fitted.keys.map((k, j) => {
    const raw = specs.find((s) => s.key === k)!.feature(p, fitted.catShare);
    return (raw - fitted.means[j]!) / fitted.sds[j]!;
  });
}

function recordChance(ageYears: number, z: number[], beta: number[], logShape: number): number {
  const k = Math.exp(clampTo(logShape, -2, 2));
  const logLambda = clampTo(beta[0]! + z.reduce((s, v, j) => s + v * beta[j + 1]!, 0), -6, 6);
  const u = Math.exp(clampTo(k * (Math.log(Math.max(ageYears, 1 / 365)) - logLambda), -30, 30));
  return clampTo(1 - Math.exp(-u), 1e-9, 1 - 1e-9);
}

/**
 * Fit the Weibull odds model by gradient ascent on the Bernoulli
 * log-likelihood of the peers' current record (fixed step, fixed
 * iterations — deterministic, no randomness).
 */
function fitOdds(train: SnapshotProtocol[], asOf: string, keys: string[], specs: OddsTermSpec[], model: ModelConstants): FittedOdds {
  const { map: catShare, base } = categoryTokenShare(train);
  const medianAgeYears = median(train.map((p) => peerAgeYears(p, asOf, 1)));
  const raw = train.map((p) => keys.map((k) => specs.find((s) => s.key === k)!.feature(p, catShare)));
  const y = train.map((p) => (hasTokenRecord(p) ? 1 : 0));
  const ages = train.map((p) => peerAgeYears(p, asOf, medianAgeYears));
  const k = keys.length;
  const means = k === 0 ? [] : raw[0]!.map((_, j) => raw.reduce((s, r) => s + r[j]!, 0) / raw.length);
  const sds = k === 0 ? [] : raw[0]!.map((_, j) => Math.sqrt(raw.reduce((s, r) => s + (r[j]! - means[j]!) * (r[j]! - means[j]!), 0) / raw.length) || 1);
  const z = raw.map((r) => r.map((v, j) => (v - means[j]!) / sds[j]!));
  const beta = Array(k + 1).fill(0);
  beta[0] = Math.log(Math.max(medianAgeYears, 0.1));
  let logShape = 0;
  const step = 0.5 / train.length;
  for (let it = 0; it < 2500; it++) {
    const shape = Math.exp(clampTo(logShape, -2, 2));
    const gradBeta = Array(k + 1).fill(0);
    let gradShape = 0;
    for (let i = 0; i < train.length; i++) {
      const logLambda = clampTo(beta[0]! + z[i]!.reduce((s, v, j) => s + v * beta[j + 1]!, 0), -6, 6);
      const logAge = Math.log(ages[i]!);
      const u = Math.exp(clampTo(shape * (logAge - logLambda), -30, 30));
      const w = (u > 30 ? 0 : y[i]! / Math.expm1(u)) - (1 - y[i]!);
      gradBeta[0] += w * -shape * u;
      for (let j = 0; j < k; j++) gradBeta[j + 1]! += w * -shape * u * z[i]![j]!;
      gradShape += w * shape * u * (logAge - logLambda);
    }
    for (let j = 0; j <= k; j++) beta[j]! += step * gradBeta[j]!;
    logShape = clampTo(logShape + step * gradShape, -2, 2);
  }
  return { beta, logShape, means, sds, keys, catShare, baseRate: base, medianAgeYears };
}

function predictRecorded(p: SnapshotProtocol, asOf: string, fitted: FittedOdds, specs: OddsTermSpec[]): number {
  return recordChance(peerAgeYears(p, asOf, fitted.medianAgeYears), oddsFeatures(p, fitted, specs), fitted.beta, fitted.logShape);
}

/** Forward odds: P(records within the horizon | not yet) — falls as the no-token run lengthens. */
export function forwardOdds(p: SnapshotProtocol, asOf: string, fitted: FittedOdds, specs: OddsTermSpec[], model: ModelConstants): number {
  const age = peerAgeYears(p, asOf, fitted.medianAgeYears);
  const z = oddsFeatures(p, fitted, specs);
  const now = recordChance(age, z, fitted.beta, fitted.logShape);
  const later = recordChance(age + model.odds_horizon_years, z, fitted.beta, fitted.logShape);
  return clampTo(now >= 1 ? 0 : (later - now) / (1 - now), model.odds_min, model.odds_max);
}

function brierScore(preds: number[], outcomes: number[]): number {
  return preds.length === 0 ? 0 : preds.reduce((s, p, i) => s + (p - outcomes[i]!) * (p - outcomes[i]!), 0) / preds.length;
}

export function selectOddsTerms(peers: SnapshotProtocol[], asOf: string, specs: OddsTermSpec[], model: ModelConstants): {
  terms: OddsTermResult[];
  kept: string[];
  baseRate: number;
  baseTenFold: number;
  baseWalkForward: number;
  ageOnlyTenFold: number;
  ageOnlyWalkForward: number;
  finalTenFold: number;
  finalWalkForward: number;
  calledRightPct: number;
  wfN: { train: number; test: number };
} {
  const outcomes = peers.map((p) => (hasTokenRecord(p) ? 1 : 0));
  const baseRate = outcomes.reduce((s, v) => s + v, 0) / outcomes.length;
  const baseTenFold = brierScore(outcomes.map(() => baseRate), outcomes);
  const split = Math.floor(peers.length * model.walk_forward_frac);
  const wfTrain = peers.slice(0, split);
  const wfTest = peers.slice(split);
  const wfBaseRate = wfTrain.filter((p) => hasTokenRecord(p)).length / wfTrain.length;
  const baseWalkForward = brierScore(wfTest.map(() => wfBaseRate), wfTest.map((p) => (hasTokenRecord(p) ? 1 : 0)));
  const scoreWith = (keys: string[]): { tenFold: number; wf: number; calledRight: number } => {
    const preds: number[] = [];
    const outs: number[] = [];
    for (let f = 0; f < model.odds_folds; f++) {
      const fitted = fitOdds(peers.filter((_, i) => i % model.odds_folds !== f), asOf, keys, specs, model);
      for (const p of peers.filter((_, i) => i % model.odds_folds === f)) {
        preds.push(predictRecorded(p, asOf, fitted, specs));
        outs.push(hasTokenRecord(p) ? 1 : 0);
      }
    }
    const fittedWf = fitOdds(wfTrain, asOf, keys, specs, model);
    const calledRight = preds.filter((p, i) => (p >= 0.5 ? 1 : 0) === outs[i]).length / preds.length;
    return {
      tenFold: brierScore(preds, outs),
      wf: brierScore(wfTest.map((p) => predictRecorded(p, asOf, fittedWf, specs)), wfTest.map((p) => (hasTokenRecord(p) ? 1 : 0))),
      calledRight,
    };
  };
  const terms: OddsTermResult[] = [];
  const kept: string[] = [];
  let curScore = scoreWith([]);
  const ageOnlyScore = curScore;
  let calledRightPct = curScore.calledRight;
  for (const spec of specs) {
    const withTerm = scoreWith([...kept, spec.key]);
    const keep = withTerm.tenFold < curScore.tenFold && withTerm.wf < curScore.wf;
    if (keep) {
      kept.push(spec.key);
      calledRightPct = withTerm.calledRight;
      curScore = withTerm;
    }
    terms.push({ term: spec.key, label: spec.label, brier_ten_fold: round4(withTerm.tenFold), brier_walk_forward: round4(withTerm.wf), kept: keep });
  }
  return {
    terms,
    kept,
    baseRate: round4(baseRate),
    baseTenFold: round4(baseTenFold),
    baseWalkForward: round4(baseWalkForward),
    ageOnlyTenFold: round4(ageOnlyScore.tenFold),
    ageOnlyWalkForward: round4(ageOnlyScore.wf),
    finalTenFold: round4(curScore.tenFold),
    finalWalkForward: round4(curScore.wf),
    calledRightPct: round4(calledRightPct),
    wfN: { train: wfTrain.length, test: wfTest.length },
  };
}

/** Peer-set experiment: the stand-alone subset is adopted only if it beats the full dated set on BOTH Brier scores. */
export function compareOddsPeerSets(peers: SnapshotProtocol[], asOf: string, specs: OddsTermSpec[], model: ModelConstants): {
  test: OddsPeerSetTest;
  adoptedPeers: SnapshotProtocol[];
  adoptedSelection: ReturnType<typeof selectOddsTerms>;
} {
  const restricted = peers.filter(isStandAlone);
  const fullSelection = selectOddsTerms(peers, asOf, specs, model);
  const restrictedSelection = selectOddsTerms(restricted, asOf, specs, model);
  const adopted: 'full' | 'stand-alone' =
    restrictedSelection.finalTenFold < fullSelection.finalTenFold && restrictedSelection.finalWalkForward < fullSelection.finalWalkForward
      ? 'stand-alone'
      : 'full';
  const note =
    `Stand-alone peer set tested (${restricted.length} of ${peers.length} dated peers): ` +
    `ten-fold Brier ${restrictedSelection.finalTenFold} vs ${fullSelection.finalTenFold} full, ` +
    `walk-forward ${restrictedSelection.finalWalkForward} vs ${fullSelection.finalWalkForward} full — ` +
    (adopted === 'stand-alone'
      ? 'restricted set adopted: it beat the full set on both Brier scores.'
      : 'full set kept: the restricted set did not beat it on both Brier scores.');
  return {
    test: {
      adopted,
      full_peers: peers.length,
      full_token_peers: peers.filter((p) => hasTokenRecord(p)).length,
      full_brier_ten_fold: fullSelection.finalTenFold,
      full_brier_walk_forward: fullSelection.finalWalkForward,
      restricted_peers: restricted.length,
      restricted_token_peers: restricted.filter((p) => hasTokenRecord(p)).length,
      restricted_brier_ten_fold: restrictedSelection.finalTenFold,
      restricted_brier_walk_forward: restrictedSelection.finalWalkForward,
      note,
    },
    adoptedPeers: adopted === 'stand-alone' ? restricted : peers,
    adoptedSelection: adopted === 'stand-alone' ? restrictedSelection : fullSelection,
  };
}

// ------------------------------------------------------------------ farm verdicts, costed per chain

/** The chain a farm runs on: the first chain the protocol names. */
export function primaryChain(p: SnapshotProtocol): string {
  return p.chains[0] ?? 'its main chain';
}

/** Stated gas cost of one transaction on a chain, from the model's table. */
export function chainGasUsd(chain: string, model: ModelConstants): number {
  return model.chain_gas_usd[chain] ?? model.chain_gas_default_usd;
}

/**
 * The costed verdict at the stated scenario, priced on the protocol's own
 * chain: the plan makes `plan_txs` transactions (setup, deposits, one
 * action a week over the hold, the two-step exit), each at that chain's
 * stated gas cost, plus a tenth of a percent of the ticket in swap and
 * slippage fees. The expected drop is the implied value times the drop
 * share times the ticket's slice of TVL. FARM when net per hour clears
 * the bar, THIN when net is positive below it, SKIP when negative.
 */
export function farmVerdict(impliedValueUsd: number, p: SnapshotProtocol, ticketUsd: number, dropSharePct: number, model: ModelConstants): BoardRow['farm'] {
  const chain = primaryChain(p);
  const gasPerTx = chainGasUsd(chain, model);
  const gasTotal = model.plan_txs * gasPerTx;
  const share = p.tvl_usd > 0 ? ticketUsd / p.tvl_usd : 0;
  const expectedDrop = impliedValueUsd * (dropSharePct / 100) * share;
  const fees = gasTotal + model.gas_pct * ticketUsd;
  const capitalCharge = ticketUsd * (model.capital_rate_pct / 100) * (model.hold_days / 365);
  const net = expectedDrop - fees - capitalCharge;
  const netPerHour = net / model.work_hours;
  const verdict: BoardRow['farm']['verdict'] = netPerHour >= model.farm_bar_per_hour ? 'FARM' : net > 0 ? 'THIN' : 'SKIP';
  const breakEven = share > 0 ? (fees + capitalCharge) / ((dropSharePct / 100) * share) : 0;
  return {
    ticket_usd: ticketUsd,
    hold_days: model.hold_days,
    chain,
    gas_per_tx_usd: round2(gasPerTx),
    plan_txs: model.plan_txs,
    gas_total_usd: round2(gasTotal),
    expected_drop_usd: round2(expectedDrop),
    fees_usd: round2(fees),
    capital_charge_usd: round2(capitalCharge),
    hours: model.work_hours,
    net_usd: round2(net),
    net_per_hour_usd: round2(netPerHour),
    break_even_usd: Math.round(breakEven),
    verdict,
  };
}

// ------------------------------------------------------------------ farm steps

export function planType(p: SnapshotProtocol): string {
  const category = (p.category ?? '').toLowerCase();
  if (category.includes('lend') || category.includes('cdp') || category.includes('collateral')) return 'Supply and borrow';
  if (category.includes('dex') || category.includes('yield') || category.includes('leveraged farm')) return 'Liquidity and swaps';
  if (category.includes('perpetual') || category.includes('derivative')) return 'Margin and trades';
  if (category.includes('prediction')) return 'Market positions';
  if (category.includes('curator') || category.includes('allocator') || category.includes('risk')) return 'Curated vault';
  if (category.includes('stable')) return 'Mint and hold';
  if (category.includes('rwa')) return 'Yield-bearing asset';
  if (category.includes('insurance')) return 'Cover position';
  if (category.includes('launchpad')) return 'Sale allocation';
  if (category.includes('basis')) return 'Basis vault';
  return 'Core product';
}

type FarmActionFn = (name: string, capital: number, chain: string) => string;

const PRIMARY_ACTIONS: { match: string[]; run: FarmActionFn }[] = [
  { match: ['lend', 'cdp', 'collateral'], run: (name, capital, chain) => `Supply $${capital} of USDC to ${name} on ${chain} and leave the supply open so it keeps earning and accruing activity.` },
  { match: ['dex', 'yield', 'leveraged farm'], run: (name, capital, chain) => `Add $${capital} of liquidity to ${name}'s deepest pool on ${chain} and keep the position in the pool.` },
  { match: ['perpetual', 'derivative'], run: (name, capital, chain) => `Post $${capital} of USDC as margin on ${name} and open one small hedged position you can leave running.` },
  { match: ['prediction'], run: (name, capital, chain) => `Fund $${capital} and take one position on a live ${name} market, then hold it until the market settles.` },
  { match: ['curator', 'allocator', 'risk'], run: (name, capital, chain) => `Deposit $${capital} into a ${name} vault on ${chain} and hold the vault shares for the full hold.` },
  { match: ['stable'], run: (name, capital, chain) => `Mint or buy $${capital} of the stable asset through ${name} on ${chain} and keep it in the wallet.` },
  { match: ['rwa'], run: (name, capital, chain) => `Mint $${capital} of ${name}'s yield-bearing asset on ${chain} and hold it through at least one payout.` },
  { match: ['insurance'], run: (name, capital, chain) => `Buy $${capital} of cover from ${name} on ${chain} and keep the policy in force for the whole hold.` },
  { match: ['launchpad'], run: (name, capital, chain) => `Commit $${capital} of USDC to ${name}'s next sale on ${chain} and keep the allocation receipt.` },
  { match: ['basis'], run: (name, capital, chain) => `Deposit $${capital} of USDC into ${name}'s basis vault on ${chain} and leave the position open.` },
];

function primaryAction(p: SnapshotProtocol, capital: number, chain: string): string {
  const category = (p.category ?? '').toLowerCase();
  for (const entry of PRIMARY_ACTIONS) if (entry.match.some((key) => category.includes(key))) return entry.run(p.name, capital, chain);
  return `Deposit $${capital} of USDC into ${p.name} on ${chain} and keep the position open.`;
}

const WEEKLY_ACTIONS: { match: string[]; run: FarmActionFn }[] = [
  { match: ['lend', 'cdp', 'collateral'], run: (name, capital, chain) => `Borrow $25 of USDC against your ${name} supply on ${chain} and repay it within the week, leaving the supply open.` },
  { match: ['dex', 'yield', 'leveraged farm'], run: (name, capital, chain) => `Swap about $25 through ${name}'s main pool on ${chain} and claim any fees your liquidity earned.` },
  { match: ['perpetual', 'derivative'], run: (name, capital, chain) => `Close your ${name} position and reopen a fresh small one, so the account shows a new trade every week.` },
  { match: ['prediction'], run: (name, capital, chain) => `Settle one finished ${name} market and put a fresh $25 on the next one that opens.` },
  { match: ['curator', 'allocator', 'risk'], run: (name, capital, chain) => `Move $${capital} between two ${name} vaults on ${chain} once a month so the wallet stays active without leaving.` },
  { match: ['stable'], run: (name, capital, chain) => `Swap about $25 into and back out of the stable asset on ${name}, so the wallet shows two-way use.` },
  { match: ['rwa'], run: (name, capital, chain) => `Claim one payout from ${name} on ${chain} and put it straight back into the same asset.` },
  { match: ['insurance'], run: (name, capital, chain) => `Top up $${capital} of cover on ${name} before the policy lapses, so the position never gaps.` },
  { match: ['launchpad'], run: (name, capital, chain) => `Stake or vote with the allocation receipt on ${name} between sales, so the account never sits idle.` },
  { match: ['basis'], run: (name, capital, chain) => `Claim one funding payout from ${name} on ${chain} and leave the vault position untouched.` },
];

function weeklyAction(p: SnapshotProtocol, capital: number, chain: string): string {
  const category = (p.category ?? '').toLowerCase();
  for (const entry of WEEKLY_ACTIONS) if (entry.match.some((key) => category.includes(key))) return entry.run(p.name, capital, chain);
  return `Make one small action of about $25 on ${p.name} each week — a swap, a deposit or a claim — so the wallet never looks dormant.`;
}

function gasText(chain: string, model: ModelConstants, txs: number): string {
  const per = chainGasUsd(chain, model);
  const total = per * txs;
  return txs === 1 ? `about $${per.toFixed(2)} of gas on ${chain}` : `about $${total.toFixed(2)} of gas on ${chain} (${txs} transactions at $${per.toFixed(2)})`;
}

/**
 * Eight steps, each with a day, a cost and a time, derived from the
 * protocol's own record (category, chains, TVL, age) — never a hand-written
 * list of names. Gas is priced on the chain each step runs on. The last
 * step is the exit: a farm with no unwind plan is a position you cannot
 * leave.
 */
export function farmSteps(p: SnapshotProtocol, ticketUsd: number, holdDays: number, model: ModelConstants): string[] {
  const chain = primaryChain(p);
  const secondCapital = Math.max(250, Math.floor(ticketUsd / 2));
  const otherChain = p.chains.length > 1 ? p.chains[1]! : null;
  const plan: { day: string; text: string; cost: string; time: string }[] = [
    {
      day: 'Day 0',
      text: `Set up a fresh wallet for this farm alone, fund it with the $${ticketUsd} ticket plus gas, and write the seed phrase on paper kept offline.`,
      cost: gasText(chain, model, 1) + ' for the first transaction',
      time: '10 minutes',
    },
    {
      day: 'Day 0',
      text: primaryAction(p, ticketUsd, chain),
      cost: `$${ticketUsd} of capital and ${gasText(chain, model, 1)}`,
      time: '15 minutes to set up',
    },
    otherChain === null
      ? {
          day: 'Day 1',
          text: `Add a second, smaller position of $${secondCapital} in a different ${p.name} market or pool, so the wallet is not a one-transaction account.`,
          cost: `$${secondCapital} of capital and ${gasText(chain, model, 1)}`,
          time: '10 minutes',
        }
      : {
          day: 'Day 1',
          text: `Repeat the same deposit on ${otherChain} with $${secondCapital}, so the wallet is active on two chains ${p.name} supports.`,
          cost: `$${secondCapital} of capital and ${gasText(otherChain, model, 1)}`,
          time: '10 minutes',
        },
    {
      day: `Days 1-${holdDays}`,
      text: `Hold both positions for the full ${holdDays} days without withdrawing, so the activity spans more than one snapshot of the protocol's users.`,
      cost: `the $${ticketUsd} stays in the positions`,
      time: `${holdDays} days`,
    },
    {
      day: 'Weekly',
      text: weeklyAction(p, secondCapital, chain),
      cost: `${gasText(chain, model, 1)} a week`,
      time: '10 minutes a week',
    },
    {
      day: 'Weekly',
      text: `Open ${p.name}'s own points or rewards page from its official site and confirm the wallet and positions show; never connect the wallet to a link from a message, a search ad or a social post.`,
      cost: 'no fee to check',
      time: '5 minutes a week',
    },
    {
      day: 'Before exit',
      text: `Before withdrawing, check the same official page for any claim window and claim only from the link it publishes; never pay a fee to claim, and never sign a transaction you cannot read.`,
      cost: 'no fee to check',
      time: '10 minutes',
    },
    {
      day: 'Exit',
      text: `Unwind in two halves a week apart so one failed withdrawal never strands the whole position, and log the wallet, the dates and every transaction hash in a farm log.`,
      cost: gasText(chain, model, 2) + ' to unwind',
      time: '10 minutes, a week apart',
    },
  ];
  return plan.map((step) => {
    let line = `${step.day} — ${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
    if (line.length > 600) line = `${line.slice(0, 596)}...`;
    return line;
  });
}

// ------------------------------------------------------------------ ledger

export function buildLedger(snapshot: Snapshot, board: BoardRow[], model: ModelConstants): LedgerGroup[] {
  const watchlist = new Set(snapshot.watchlist);
  const boardBySlug = new Map(board.map((r) => [r.slug, r]));
  const counts = {
    rankedWatchlist: 0, rankedEarly: 0, rankedOffList: 0,
    tokenComp: 0, tokenOther: 0, tokenRecordedNoCap: 0,
    outBridge: 0, outLiquidStaking: 0, outExchange: 0, outVersionedWrapped: 0, outOther: 0,
  };
  for (const p of snapshot.protocols) {
    if (boardBySlug.has(p.slug)) {
      if (watchlist.has(p.slug)) counts.rankedWatchlist++;
      else if (p.tvl_usd >= snapshot.floor_usd) counts.rankedOffList++;
      else counts.rankedEarly++;
    } else if (p.mcap_usd !== null && p.mcap_usd > 0) {
      if (isComp(p, model)) counts.tokenComp++;
      else counts.tokenOther++;
    } else if (p.gecko_id !== null || p.symbol !== null) {
      counts.tokenRecordedNoCap++;
    } else if (p.category === 'Bridge' || p.category === 'Canonical Bridge') {
      counts.outBridge++;
    } else if (p.category === 'Liquid Staking' || p.category === 'Liquid Restaking' || p.category === 'Restaked BTC') {
      counts.outLiquidStaking++;
    } else if (p.category === 'CEX') {
      counts.outExchange++;
    } else if (VERSIONED_NAME.test(p.name) || WRAPPED_WORD.test(p.name)) {
      counts.outVersionedWrapped++;
    } else {
      counts.outOther++;
    }
  }
  return [
    { key: 'ranked-watchlist', label: 'Ranked, watchlist', count: counts.rankedWatchlist },
    { key: 'ranked-early', label: 'Ranked, early below the floor', count: counts.rankedEarly },
    { key: 'ranked-off-list', label: 'Ranked, off-list above the floor', count: counts.rankedOffList },
    { key: 'token-comp', label: 'Token trades, priced comp', count: counts.tokenComp },
    { key: 'token-other', label: 'Token trades, not a comp', count: counts.tokenOther },
    { key: 'token-recorded', label: 'Token recorded, no usable cap', count: counts.tokenRecordedNoCap },
    { key: 'out-bridge', label: 'Out, bridge', count: counts.outBridge },
    { key: 'out-liquid-staking', label: 'Out, liquid staking', count: counts.outLiquidStaking },
    { key: 'out-exchange', label: 'Out, exchange', count: counts.outExchange },
    { key: 'out-versioned', label: 'Out, versioned or wrapped', count: counts.outVersionedWrapped },
    { key: 'out-other', label: 'Out, no category or other', count: counts.outOther },
  ];
}

// ------------------------------------------------------------------ checksum

export function fnv1aHex(text: string): string {
  let hash = 0x811c9dc5;
  for (const b of Buffer.from(text, 'utf8')) {
    hash ^= b;
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

// ------------------------------------------------------------------ build

function byImpliedThenSlug(a: { implied: number; p: SnapshotProtocol }, b: { implied: number; p: SnapshotProtocol }): number {
  return b.implied - a.implied || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0);
}

export function radarRow(row: BoardRow, tier: RadarRow['tier'], plan: string): RadarRow {
  return {
    rank: row.rank,
    slug: row.slug,
    name: row.name,
    category: row.category,
    chains: row.chains,
    tvl_usd: row.tvl_usd,
    change_7d: row.change_7d,
    mcap_usd: row.mcap_usd,
    listed_at: row.listed_at,
    age_days: row.age_days,
    tier,
    implied_value_usd: row.implied_value_usd,
    launch_value_usd: row.model.launch_value_usd,
    token_odds: row.model.token_odds,
    odds_age_known: row.model.odds_age_known,
    size_base: row.model.size_base,
    cat_factor: row.model.cat_factor,
    comp_members: row.model.comp_members,
    level_factor: row.model.level_factor,
    range_p25_usd: row.model.range_p25_usd,
    range_p75_usd: row.model.range_p75_usd,
    range_p10_usd: row.model.range_p10_usd,
    range_p90_usd: row.model.range_p90_usd,
    conformal_low_usd: row.model.conformal_low_usd,
    conformal_high_usd: row.model.conformal_high_usd,
    conformal_band: row.model.conformal_band,
    rank_best: row.model.rank_best,
    rank_worst: row.model.rank_worst,
    ticket_usd: row.farm.ticket_usd,
    hold_days: row.farm.hold_days,
    gas_per_tx_usd: row.farm.gas_per_tx_usd,
    expected_drop_usd: row.farm.expected_drop_usd,
    fees_usd: row.farm.fees_usd,
    capital_charge_usd: row.farm.capital_charge_usd,
    hours: row.farm.hours,
    net_usd: row.farm.net_usd,
    net_per_hour_usd: row.farm.net_per_hour_usd,
    break_even_usd: row.farm.break_even_usd,
    verdict: row.farm.verdict,
    plan_type: plan,
    farm_steps: row.farm_steps,
  };
}

export function buildRadar(snapshot: Snapshot, model: ModelConstants = MODEL): { board: BoardRow[]; radar: RadarData } {
  const comps = compsOf(snapshot, model);
  const fit = fitSizeCurve(comps, model);
  if (fit.slope >= 0) throw new SnapshotError('size curve slope is not negative: the comps show no size effect to calibrate from');
  const placebo = placeboGrowthMap(comps, model);

  // Value experiment: selection on LOO + walk-forward, level decision, ranges,
  // per-band conformal, then the two reporting folds.
  const specs = termSpecs(model);
  const selection = selectValueTerms(comps, snapshot.as_of, specs, model, placebo);
  const keptKeys = selection.kept;
  const looRaw = leaveOneOut(comps, snapshot.as_of, keptKeys, specs, model, placebo);
  const wfRaw = walkForward(comps, snapshot.as_of, keptKeys, specs, model, placebo);
  const level = levelFromHeldOut(looRaw);
  const levelFactor = level.level;
  const scale = (held: HeldOut): HeldOut => summarize(held.preds.map((pr) => pr * levelFactor), held.actuals);
  const loo = scale(looRaw);
  const wfScaled = scale(wfRaw);
  const wf: HeldOut & { trainN: number; testN: number; test: SnapshotProtocol[] } = { ...wfScaled, trainN: wfRaw.trainN, testN: wfRaw.testN, test: wfRaw.test };
  const ranges = rangesFromHeldOut(loo, wf, model);
  const conformal = conformalByBand(comps, loo, wf, model);
  const fiveFold = fiveFoldBySize(comps, snapshot.as_of, keptKeys, specs, model, placebo);
  const bandFold = fiveFoldByBand(comps, snapshot.as_of, keptKeys, specs, model, placebo);
  const bootSes = bootstrapValueModel(comps, snapshot.as_of, keptKeys, specs, model, placebo);
  const finalFit = fitValue(comps, snapshot.as_of, keptKeys, specs, model, placebo);
  const catHere = categoryEffects(comps, fit, model);
  const bandHalfWidth = new Map(conformal.bands.map((b) => [b.band, b.half_width_log10]));

  // Odds experiment: peer-set test, then the full fit on the adopted set.
  const peers = datedPeers(snapshot);
  const oddsSpecs = oddsTermSpecs(model);
  const peerSet = compareOddsPeerSets(peers, snapshot.as_of, oddsSpecs, model);
  const oddsSelection = peerSet.adoptedSelection;
  const oddsPeers = peerSet.adoptedPeers;
  const oddsFitted = fitOdds(oddsPeers, snapshot.as_of, oddsSelection.kept, oddsSpecs, model);

  // Board membership: the watchlist as the floor, then every other rankable protocol.
  const index = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const chosen = new Map<string, SnapshotProtocol>();
  for (const slug of snapshot.watchlist) {
    const found = index.get(slug);
    if (found !== undefined) chosen.set(slug, found);
  }
  for (const proto of snapshot.protocols) {
    if (!chosen.has(proto.slug) && isRankable(proto)) chosen.set(proto.slug, proto);
  }
  const watchlistSet = new Set(snapshot.watchlist);

  const scored = [...chosen.values()].map((p) => {
    const age = ageDays(snapshot.as_of, p.listed_at);
    const launch = Math.max(1, Math.round(priceLaunch(p, snapshot.as_of, finalFit, specs) * levelFactor));
    const odds = forwardOdds(p, snapshot.as_of, oddsFitted, oddsSpecs, model);
    const implied = Math.max(1, Math.round(launch * odds));
    return {
      p,
      age,
      launch,
      odds: round4(odds),
      implied,
      sizeBase: round4(sizeBaseFor(p.tvl_usd, fit)),
      catFactor: p.category === null ? null : round4(catHere.get(p.category) ?? 0),
      compMembers: comps.filter((q) => q.category === p.category).length,
      band: bandOf(p.tvl_usd, conformal.edges),
      farm: farmVerdict(implied, p, model.ticket_usd, model.drop_share_pct, model),
      steps: farmSteps(p, model.ticket_usd, model.hold_days, model),
    };
  });
  scored.sort(byImpliedThenSlug);
  const board: BoardRow[] = scored.map((s, i) => {
    const hw = bandHalfWidth.get(s.band) ?? conformal.globalHalfWidth;
    return {
      rank: i + 1,
      slug: s.p.slug,
      name: s.p.name,
      category: s.p.category,
      chains: s.p.chains,
      tvl_usd: s.p.tvl_usd,
      change_7d: s.p.change_7d,
      mcap_usd: s.p.mcap_usd,
      listed_at: s.p.listed_at,
      gecko_id: s.p.gecko_id,
      symbol: s.p.symbol,
      token_status: 'pre-token',
      age_days: s.age,
      implied_value_usd: s.implied,
      model: {
        launch_value_usd: s.launch,
        token_odds: s.odds,
        odds_age_known: s.age !== null,
        size_base: s.sizeBase,
        cat_factor: s.catFactor,
        comp_members: s.compMembers,
        level_factor: levelFactor,
        range_p25_usd: Math.max(1, Math.round(s.implied * Math.pow(10, ranges.p25))),
        range_p75_usd: Math.max(1, Math.round(s.implied * Math.pow(10, ranges.p75))),
        range_p10_usd: Math.max(1, Math.round(s.implied * Math.pow(10, ranges.p10))),
        range_p90_usd: Math.max(1, Math.round(s.implied * Math.pow(10, ranges.p90))),
        conformal_low_usd: Math.max(1, Math.round(s.implied * Math.pow(10, -hw))),
        conformal_high_usd: Math.max(1, Math.round(s.implied * Math.pow(10, hw))),
        conformal_band: s.band,
        rank_best: 0,
        rank_worst: 0,
        age_days: s.age,
        growth_pct: s.p.change_7d,
      },
      farm: s.farm,
      farm_steps: s.steps,
    };
  });
  for (const row of board) {
    let best = 1;
    let worst = 1;
    for (const other of board) {
      if (other.slug === row.slug) continue;
      if (other.implied_value_usd > row.model.range_p75_usd) best++;
      if (other.implied_value_usd > row.model.range_p25_usd) worst++;
    }
    row.model.rank_best = best;
    row.model.rank_worst = worst;
  }

  const ledger = buildLedger(snapshot, board, model);
  const ledgerTotal = ledger.reduce((s, g) => s + g.count, 0);
  if (ledgerTotal !== snapshot.protocols.length) {
    throw new SnapshotError(`ledger adds to ${ledgerTotal}, not ${snapshot.protocols.length}: a protocol sits in no group`);
  }
  const verdictCounts = { FARM: 0, THIN: 0, SKIP: 0 };
  for (const r of board) verdictCounts[r.farm.verdict]++;
  const radarRows = board.map((row) => {
    const proto = index.get(row.slug)!;
    const tier: RadarRow['tier'] = watchlistSet.has(row.slug) ? 'watchlist' : proto.tvl_usd >= snapshot.floor_usd ? 'off-list' : 'early';
    return radarRow(row, tier, planType(proto));
  });
  const checksum = fnv1aHex(JSON.stringify(radarRows));
  const oddsList = board.map((r) => r.model.token_odds).sort((a, b) => a - b);

  const valueEvidence: ValueEvidence = {
    members: comps.length,
    dated_members: comps.filter((p) => p.listed_at !== null).length,
    walk_forward_train: wf.trainN,
    walk_forward_test: wf.testN,
    flat_loo_miss: round4(selection.flat.loo),
    flat_walk_forward_miss: round4(selection.flat.wf),
    base_loo_miss: round4(selection.base.loo),
    base_walk_forward_miss: round4(selection.base.wf),
    final_loo_miss: round4(loo.miss),
    final_walk_forward_miss: round4(wf.miss),
    final_five_fold_miss: round4(fiveFold.miss),
    final_band_fold_miss: round4(bandFold.miss),
    base_within_3x_loo: loo.within3,
    base_within_3x_walk_forward: wf.within3,
    level_factor: levelFactor,
    level_applied: level.applied,
    level_loo_before: level.before,
    level_loo_after: level.after,
    level_median_signed_log_error: level.medianSigned,
    terms: selection.terms,
    kept_terms: keptKeys,
    coefficients: [
      { name: 'intercept', value: round4(finalFit.beta[0]!), se: bootSes[0] ?? 0 },
      { name: 'log10 TVL slope', value: round4(finalFit.beta[1]!), se: bootSes[1] ?? 0 },
      ...keptKeys.map((k, j) => ({
        name: specs.find((s) => s.key === k)!.label,
        value: round4(finalFit.beta[j + 2]!),
        se: bootSes[j + 2] ?? 0,
      })),
    ],
    range_p25: ranges.p25,
    range_p75: ranges.p75,
    range_p10: ranges.p10,
    range_p90: ranges.p90,
    coverage_p25_p75_loo: ranges.cov2575Loo,
    coverage_p10_p90_loo: ranges.cov1090Loo,
    coverage_p25_p75_walk_forward: ranges.cov2575Wf,
    coverage_p10_p90_walk_forward: ranges.cov1090Wf,
    conformal_stated: round4(1 - model.conformal_alpha),
    conformal_global_half_width: conformal.globalHalfWidth,
    conformal_global_coverage_loo: conformal.globalCovLoo,
    conformal_global_coverage_walk_forward: conformal.globalCovWf,
    conformal_bands: conformal.bands,
  };
  const oddsEvidence: OddsEvidence = {
    peers: oddsPeers.length,
    token_peers: oddsPeers.filter((p) => hasTokenRecord(p)).length,
    base_rate: oddsSelection.baseRate,
    base_brier_ten_fold: oddsSelection.baseTenFold,
    base_brier_walk_forward: oddsSelection.baseWalkForward,
    age_only_brier_ten_fold: oddsSelection.ageOnlyTenFold,
    age_only_brier_walk_forward: oddsSelection.ageOnlyWalkForward,
    brier_ten_fold: oddsSelection.finalTenFold,
    brier_walk_forward: oddsSelection.finalWalkForward,
    walk_forward_train: oddsSelection.wfN.train,
    walk_forward_test: oddsSelection.wfN.test,
    peer_set: peerSet.test.adopted,
    peer_set_note: peerSet.test.note,
    peer_set_test: peerSet.test,
    called_right_ten_fold_pct: oddsSelection.calledRightPct,
    weibull_shape: round4(Math.exp(oddsFitted.logShape)),
    weibull_scale_years: round4(Math.exp(oddsFitted.beta[0]!)),
    age_bands: (['<1y', '1-2y', '2-3y', '3y+'] as const).map((band) => {
      const inBand = oddsPeers.filter((p) => {
        const years = peerAgeYears(p, snapshot.as_of, oddsFitted.medianAgeYears);
        return band === '<1y' ? years < 1 : band === '1-2y' ? years >= 1 && years < 2 : band === '2-3y' ? years >= 2 && years < 3 : years >= 3;
      });
      const token = inBand.filter((p) => hasTokenRecord(p)).length;
      const tokenlessOdds = inBand.filter((p) => !hasTokenRecord(p)).map((p) => forwardOdds(p, snapshot.as_of, oddsFitted, oddsSpecs, model));
      return {
        band,
        peers: inBand.length,
        token_rate: inBand.length === 0 ? 0 : round4(token / inBand.length),
        forward_odds: tokenlessOdds.length === 0 ? 0 : round4(median(tokenlessOdds)),
      };
    }),
    terms: oddsSelection.terms,
    kept_terms: oddsSelection.kept,
    coefficients: [
      { name: 'log scale at the peer means', value: round4(oddsFitted.beta[0]!) },
      ...oddsSelection.kept.map((k, j) => ({
        name: oddsSpecs.find((s) => s.key === k)!.label,
        value: round4(oddsFitted.beta[j + 1]!),
      })),
    ],
    odds_median: round4(oddsList[Math.floor(oddsList.length / 2)] ?? 0),
    odds_p75: round4(oddsList[Math.floor(oddsList.length * 0.75)] ?? 0),
    odds_max: round4(oddsList[oddsList.length - 1] ?? 0),
  };

  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model,
    model_version: MODEL_VERSION,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: board.filter((r) => !watchlistSet.has(r.slug) && r.tvl_usd < snapshot.floor_usd).length,
    offlist_size: board.filter((r) => !watchlistSet.has(r.slug) && r.tvl_usd >= snapshot.floor_usd).length,
    comp_size: comps.length,
    checksum,
    size_fit: fit,
    value: valueEvidence,
    odds: oddsEvidence,
    ledger,
    verdict_counts: verdictCounts,
    watchlist: snapshot.watchlist,
    rows: radarRows,
    comps: comps.map((p) => ({ slug: p.slug, name: p.name, tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd!, category: p.category })),
  };
  return { board, radar };
}

// ------------------------------------------------------------------ snapshot + gate

function refuse(message: string): never {
  throw new SnapshotError(message);
}

export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    refuse('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) refuse('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) refuse('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') refuse('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) refuse('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) refuse('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) refuse('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) refuse(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      refuse(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return { as_of: o.as_of, source: o.source, floor_usd: o.floor_usd, protocols, watchlist: o.watchlist as string[] };
}

export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}: a board that ranks nothing by value is not a ranking`;
  }
  for (const row of board) {
    const steps = row.farm_steps;
    if (steps.length < 3 || steps.length > 12) return `${row.slug} has ${steps.length} farm steps`;
    for (const step of steps) if (step.trim().length < 20 || step.trim().length > 600) return `${row.slug} has a farm step of ${step.trim().length} characters`;
    if (!Number.isSafeInteger(row.implied_value_usd) || row.implied_value_usd <= 0) return `${row.slug} has implied value ${row.implied_value_usd}`;
  }
  return null;
}

export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
