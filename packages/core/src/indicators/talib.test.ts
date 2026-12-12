import * as talib from 'ta-lib';
import { describe, expect, it } from 'vitest';

import { Hull } from './averages';
import { Ichimoku } from './directional';
import { Change, StochRsi } from './momentum';
import { closes, randomBars } from './test-data';
import { Aroon, EfficiencyRatio, HeikinAshi, LinearRegression, Supertrend } from './trend';
import { computeSeries } from './types';
import { Choppiness, Donchian, Keltner, PercentileRank } from './volatility';

// An independent check against TA-Lib (a test dependency only, never used by the engine) for
// indicators so far checked only against this repo's own references.
// Where the two start differently, the check starts once both have a value, or once the ATR seed
// has been forgotten.

const BARS = randomBars(11, 800);
const CLOSES = closes(BARS);
const HIGHS = BARS.map((b) => b.h);
const LOWS = BARS.map((b) => b.l);
const HLC = { high: HIGHS, low: LOWS, close: CLOSES };
const TOLERANCE = 1e-9;
const SEED_FORGOTTEN = 300;

/** A TA-Lib output as a series as long as the input, null before its first value, `shift` candles later. */
function series(begIdx: number, values: ArrayLike<number>, shift = 0): (number | null)[] {
  return BARS.map((_, i) => {
    const k = i - shift - begIdx;
    return k >= 0 && k < values.length ? (values[k] ?? null) : null;
  });
}

/**
 * Compares from `from` to the end. Without `from`, the comparison starts at TA-Lib's first value
 * and ours must have no value before it either: the warm-up is checked too.
 */
function expectSame(
  ours: readonly (number | null | undefined)[],
  reference: readonly (number | null)[],
  from?: number,
) {
  const start = from ?? reference.findIndex((v) => v !== null);
  if (from === undefined) {
    ours.slice(0, start).forEach((value, i) => {
      expect(value ?? null, `index ${String(i)} has no value in TA-Lib`).toBeNull();
    });
  }
  let compared = 0;
  for (let i = start; i < ours.length; i += 1) {
    const a = ours[i] ?? Number.NaN;
    const b = reference[i] ?? Number.NaN;
    expect(
      Math.abs(a - b),
      `index ${String(i)}: ours ${String(a)}, TA-Lib ${String(b)}`,
    ).toBeLessThan(TOLERANCE);
    compared += 1;
  }
  expect(compared).toBeGreaterThan(300);
}

const firstValue = (values: readonly unknown[]) => values.findIndex((v) => v !== null);

describe('against TA-Lib', () => {
  it('Hull(16) is HMA', () => {
    const { begIdx, values } = talib.hma(CLOSES, { timePeriod: 16 });
    expectSame(computeSeries(new Hull(16), CLOSES), series(begIdx, values));
  });

  it('Donchian(20) is DONCHIAN, and the prior channel is DONCHIAN one candle earlier', () => {
    const ours = computeSeries(new Donchian(20), BARS);
    const { begIdx, outUpperBand, outLowerBand } = talib.donchian(HLC, { timePeriod: 20 });
    expectSame(
      ours.map((v) => v?.upper),
      series(begIdx, outUpperBand),
    );
    expectSame(
      ours.map((v) => v?.lower),
      series(begIdx, outLowerBand),
    );
    expectSame(
      ours.map((v) => v?.priorUpper),
      series(begIdx, outUpperBand, 1),
    );
    expectSame(
      ours.map((v) => v?.priorLower),
      series(begIdx, outLowerBand, 1),
    );
  });

  it('Aroon(25) is AROON', () => {
    const ours = computeSeries(new Aroon(25), BARS);
    const { begIdx, outAroonUp, outAroonDown } = talib.aroon(HLC, { timePeriod: 25 });
    expectSame(
      ours.map((v) => v?.up),
      series(begIdx, outAroonUp),
    );
    expectSame(
      ours.map((v) => v?.down),
      series(begIdx, outAroonDown),
    );
  });

  it('Choppiness(14) is CHOP (TA-Lib starts one candle later: its first true range needs a previous close)', () => {
    const { begIdx, values } = talib.chop(HLC, { timePeriod: 14 });
    expectSame(computeSeries(new Choppiness(14), BARS), series(begIdx, values), begIdx);
  });

  it('EfficiencyRatio(20) is ER', () => {
    const { begIdx, values } = talib.er(CLOSES, { timePeriod: 20 });
    expectSame(computeSeries(new EfficiencyRatio(20), CLOSES), series(begIdx, values));
  });

  it('LinearRegression(30) is LINEARREG and LINEARREG_SLOPE, and r2 the square of CORREL with time', () => {
    const ours = computeSeries(new LinearRegression(30), CLOSES);
    const endpoint = talib.linearreg(CLOSES, { timePeriod: 30 });
    const slope = talib.linearregSlope(CLOSES, { timePeriod: 30 });
    const correl = talib.correl(
      CLOSES.map((_, i) => i),
      CLOSES,
      { timePeriod: 30 },
    );
    expectSame(
      ours.map((v) => v?.endpoint),
      series(endpoint.begIdx, endpoint.values),
    );
    expectSame(
      ours.map((v) => v?.slope),
      series(slope.begIdx, slope.values),
    );
    expectSame(
      ours.map((v) => v?.r2),
      series(
        correl.begIdx,
        correl.values.map((r) => r * r),
      ),
    );
  });

  it('PercentileRank(50) is PERCENTRANK', () => {
    const { begIdx, values } = talib.percentrank(CLOSES, { timePeriod: 50 });
    expectSame(computeSeries(new PercentileRank(50), CLOSES), series(begIdx, values));
  });

  it('Keltner(20, 1.5, ATR 14) is EMA plus and minus 1.5 ATR once the ATR seed has been forgotten', () => {
    // TA-Lib's own KC centres on the typical price, so the channel is built from EMA and ATR.
    const ours = computeSeries(new Keltner(20, 1.5, 14), BARS);
    const ema = talib.ema(CLOSES, { timePeriod: 20 });
    const atr = talib.atr(HLC, { timePeriod: 14 });
    const middle = series(ema.begIdx, ema.values);
    const width = series(atr.begIdx, atr.values).map((a) => (a === null ? null : 1.5 * a));
    const band = (sign: number) =>
      middle.map((m, i) => {
        const w = width[i] ?? null;
        return m === null || w === null ? null : m + sign * w;
      });
    expectSame(
      ours.map((v) => v?.middle),
      middle,
    );
    expectSame(
      ours.map((v) => v?.upper),
      band(1),
      SEED_FORGOTTEN,
    );
    expectSame(
      ours.map((v) => v?.lower),
      band(-1),
      SEED_FORGOTTEN,
    );
  });

  it('HeikinAshi candles are HA', () => {
    const ours = computeSeries(new HeikinAshi(), BARS);
    const ha = talib.ha({ open: BARS.map((b) => b.o), high: HIGHS, low: LOWS, close: CLOSES });
    expectSame(
      ours.map((v) => v?.o),
      series(ha.begIdx, ha.outHaOpen),
    );
    expectSame(
      ours.map((v) => v?.h),
      series(ha.begIdx, ha.outHaHigh),
    );
    expectSame(
      ours.map((v) => v?.l),
      series(ha.begIdx, ha.outHaLow),
    );
    expectSame(
      ours.map((v) => v?.c),
      series(ha.begIdx, ha.outHaClose),
    );
  });

  it("Supertrend(10, 3) is SUPERTREND: the same direction from TA-Lib's first value, the same line once the ATR seed has been forgotten", () => {
    const ours = computeSeries(new Supertrend(10, 3), BARS);
    const { begIdx, outSupertrend, outTrend } = talib.supertrend(HLC, {
      timePeriod: 10,
      multiplier: 3,
    });
    const trend = series(begIdx, outTrend);
    const directions = ours.map((v) => v?.direction ?? null);
    const compared = trend.filter((t, i) => {
      if (t === null) return false;
      expect(directions[i], `index ${String(i)}`).toBe(t > 0 ? 'UP' : 'DOWN');
      return true;
    });
    expect(compared.length).toBeGreaterThan(300);
    expect(new Set(compared).size).toBe(2);
    expectSame(
      ours.map((v) => v?.value),
      series(begIdx, outSupertrend),
      SEED_FORGOTTEN,
    );
  });

  it('Ichimoku(9, 26, 52, 26) is ICHIMOKU: the cloud that applies now is the one TA-Lib computed 26 candles ago', () => {
    const ours = computeSeries(new Ichimoku(9, 26, 52, 26), BARS);
    const from = firstValue(ours);
    const ichimoku = talib.ichimoku(HLC, { tenkanPeriod: 9, kijunPeriod: 26, senkouBPeriod: 52 });
    const line = (values: ArrayLike<number>, shift = 0) => series(ichimoku.begIdx, values, shift);
    const chikou = talib.mom(CLOSES, { timePeriod: 26 });
    expectSame(
      ours.map((v) => v?.tenkan),
      line(ichimoku.outTenkanSen),
      from,
    );
    expectSame(
      ours.map((v) => v?.kijun),
      line(ichimoku.outKijunSen),
      from,
    );
    expectSame(
      ours.map((v) => v?.futureSpanA),
      line(ichimoku.outSenkouSpanA),
      from,
    );
    expectSame(
      ours.map((v) => v?.futureSpanB),
      line(ichimoku.outSenkouSpanB),
      from,
    );
    expectSame(
      ours.map((v) => v?.spanA),
      line(ichimoku.outSenkouSpanA, 26),
    );
    expectSame(
      ours.map((v) => v?.spanB),
      line(ichimoku.outSenkouSpanB, 26),
    );
    expectSame(
      ours.map((v) => v?.chikouDelta),
      series(chikou.begIdx, chikou.values),
      from,
    );
  });

  it('StochRsi(14, 14, 3, 3) is STOCHRSI, and d the slow stochastic of the RSI', () => {
    const ours = computeSeries(new StochRsi(14, 14, 3, 3), CLOSES);
    const from = firstValue(ours);
    const fast = talib.stochrsi(CLOSES, {
      timePeriod: 14,
      fastKPeriod: 14,
      fastDPeriod: 3,
      fastDMaType: talib.MAType.SMA,
    });
    const rsi = talib.rsi(CLOSES, { timePeriod: 14 });
    const slow = talib.stoch(
      { high: rsi.values, low: rsi.values, close: rsi.values },
      {
        fastKPeriod: 14,
        slowKPeriod: 3,
        slowKMaType: talib.MAType.SMA,
        slowDPeriod: 3,
        slowDMaType: talib.MAType.SMA,
      },
    );
    expectSame(
      ours.map((v) => v?.raw),
      series(fast.begIdx, fast.outFastK),
      from,
    );
    expectSame(
      ours.map((v) => v?.k),
      series(fast.begIdx, fast.outFastD),
      from,
    );
    expectSame(
      ours.map((v) => v?.d),
      series(rsi.begIdx + slow.begIdx, slow.outSlowD),
    );
  });

  it('Change(10) is MOM', () => {
    const { begIdx, values } = talib.mom(CLOSES, { timePeriod: 10 });
    expectSame(computeSeries(new Change(10), CLOSES), series(begIdx, values));
  });

  it('is not vacuous: a different period is noticed', () => {
    const { begIdx, values } = talib.hma(CLOSES, { timePeriod: 16 });
    expect(() => {
      expectSame(computeSeries(new Hull(15), CLOSES), series(begIdx, values), 20);
    }).toThrow();
  });
});
