import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts'

export function indicators(prices: number[], dayAgo = prices.at(-25)) {
  if (prices.length < 25) return null
  const last = prices.at(-1)!
  const band = prices.slice(-20)
  const mean = band.reduce((a, b) => a + b) / band.length
  const sd = Math.sqrt(band.reduce((s, p) => s + (p - mean) ** 2, 0) / band.length)
  let gain = 0, loss = 0, squares = 0
  let ema = prices[0], prior = ema
  for (let i = 1; i < prices.length; i++) {
    ema += (prices[i] - ema) * 2 / 25
    if (i === prices.length - 7) prior = ema
    const delta = prices[i] - prices[i - 1]
    if (i >= prices.length - 14) {
      gain += Math.max(0, delta)
      loss += Math.max(0, -delta)
    }
    if (i >= prices.length - 20) squares += (delta / prices[i - 1]) ** 2
  }
  return {
    z: sd ? (last - mean) / sd : 0,
    rsi: gain + loss ? 100 * gain / (gain + loss) : 50,
    slope: ema / prior - 1,
    momentum: dayAgo ? last / dayAgo - 1 : null,
    discount: mean / last - 1,
    volatility: Math.sqrt(squares / 20),
  }
}

type Signal = NonNullable<ReturnType<typeof indicators>>
export function dip(s: Signal) {
  return s.z < -1.2 && s.rsi < 35 && s.slope > -0.015
}

export function budget(state: BarsState, symbol: string, cash: bigint, vol: number, fallback: boolean) {
  const scale = Math.min(1, 0.012 / Math.max(vol, 0.0001))
  const bps = Math.floor((fallback ? 600 : 1700) * scale)
  let amount = state.equity * BigInt(bps) / 10000n
  const room = state.weightRoom(symbol)
  if (amount > room) amount = room
  if (amount > cash) amount = cash
  const impact = state.impactBps(symbol, amount)
  if (impact && impact > 20n) amount = amount * 20n / (impact + 1n)
  return amount >= BigInt(state.hello.fees.min_notional_quote_units) ? amount : 0n
}

type Holding = { start: number, fallback: boolean }
type Candidate = { symbol: string, signal: Signal, fallback: boolean }

export function strategy() {
  const history = new Map<string, number[]>()
  const hourly = new Map<number, Map<string, number>>()
  const setups = new Map<string, number>()
  const held = new Map<string, Holding>()
  const resume = new Map<string, number>()
  let entries = 0
  let peak = 0n
  let halted = false

  return {
    onBatch(state: BarsState, batch: Batch) {
      const { seq, bars, fills } = batch
      const signals = new Map<string, Signal>()
      const today = new Map<string, number>()
      hourly.set(seq, today)
      hourly.delete(seq - 25)
      for (const bar of bars) {
        const series = history.get(bar.symbol) ?? []
        series.push(Number(bar.c))
        today.set(bar.symbol, Number(bar.c))
        history.set(bar.symbol, series)
        const signal = indicators(series, hourly.get(seq - 24)?.get(bar.symbol) ?? 0)
        if (!signal) continue
        if (dip(signal)) setups.set(bar.symbol, seq)
        signals.set(bar.symbol, signal)
      }
      if (state.warmingUp) return []

      for (const fill of fills) {
        if (fill.status !== 'filled') continue
        if (fill.side === 'buy') {
          entries++
          held.set(fill.symbol, { start: seq, fallback: fill.client_id.startsWith('f') })
        } else {
          held.delete(fill.symbol)
          resume.set(fill.symbol, seq + 4)
        }
      }
      if (state.equity > peak) peak = state.equity
      if (state.equity * 100n <= peak * 82n) halted = true

      const orders: OrderInput[] = []
      const { max_open_positions, max_orders_per_bar } = state.hello.caps
      for (const [symbol, position] of state.positions) {
        const s = signals.get(symbol)
        const lot = held.get(symbol)
        if (!s || !lot) continue
        const age = seq - lot.start
        const stopped = state.value(symbol, position.qty) * 100n <= position.cost * 95n
        const exit = lot.fallback ? age >= 10 || (s.momentum ?? 0) < 0 && age >= 5
                                  : age >= 18 || s.z > -0.2 || s.rsi > 55
        if (halted || stopped || exit) {
          orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: 300 })
          if (orders.length >= max_orders_per_bar) return orders
        }
      }
      if (halted) return orders

      const candidates: Candidate[] = []
      const mid = seq - state.warmupBars >= 36
      for (const [symbol, signal] of signals) {
        if (state.positions.has(symbol) || seq < (resume.get(symbol) ?? 0)) continue
        // Give the oversold setup two hours to turn while still below the band center.
        const turning = today.get(symbol)! > history.get(symbol)!.at(-2)!
        const fallback = !(seq - (setups.get(symbol) ?? -10) <= 2 && turning &&
          signal.slope > -0.015 && signal.z < -0.2 && signal.rsi <= 55)
        if (fallback && (!mid || entries >= 4 || signal.momentum === null)) continue
        candidates.push({ symbol, signal, fallback })
      }
      candidates.sort((a, b) => Number(a.fallback) - Number(b.fallback) ||
        (a.fallback ? b.signal.momentum! - a.signal.momentum! : a.signal.z - b.signal.z) ||
        (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0))

      // Reserve current cash and slots until sales actually settle.
      let cash = state.cash
      let buys = 0
      let small = [...held.values()].filter(lot => lot.fallback).length
      for (const { symbol, signal, fallback } of candidates) {
        if (state.positions.size + buys >= Math.min(4, max_open_positions) ||
            orders.length >= max_orders_per_bar) break
        if (fallback && (entries + buys >= 4 || small >= 2)) break
        const amount = budget(state, symbol, cash, signal.volatility, fallback)
        if (!amount) continue
        if (!fallback) {
          const fees = state.hello.fees
          // The SDK truncates impact to whole bps. Reserve one more per leg
          // and leave a buffer because the exit can trigger before the mean.
          const impact = Number(state.impactBps(symbol, amount)) + 1
          const roundTripBps = 2 * (fees.fee_bps + fees.slippage_bps + impact)
          if (signal.discount * 10000 <= 1.25 * roundTripBps) continue
        }
        orders.push({ side: 'buy', symbol, notional_quote_units: amount,
          client_id: (fallback ? 'f' : 'd') + seq + '-' + symbol, max_slippage_bps: 200 })
        cash -= amount
        buys++
        if (fallback) small++
      }
      return orders
    }
  }
}

if (import.meta.main) await runBars(strategy())
