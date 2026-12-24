import test from 'node:test'
import assert from 'node:assert/strict'
import { BarsState, PROTOCOL } from '../vendor/makefun-bars.ts'
import { indicators, dip, budget, strategy } from '../main.ts'

const symbols = [...'ABCDEFG']
const hello = {
  type: 'hello', protocol: PROTOCOL, seed: '1', bar_interval: '1h',
  first_close_ms: 0, latency_bars: 1,
  symbols: symbols.map(symbol => ({symbol, mint: symbol, qty_scale: 0, price_scale: 0})),
  capital: {quote: 'USDC', quote_scale: 6, quote_units: '10000000000'},
  caps: {max_weight_bps: 2500, max_open_positions: 10, max_orders_per_bar: 16,
    shorts: false, leverage: false},
  fees: {fee_bps: 10, slippage_bps: 5, min_notional_quote_units: '1000000'}
}
const account = {cash_quote_units: '10000000000', equity_quote_units: '10000000000', positions: []}
function batch(seq, prices, positions = [], fills = []) {
  const t = seq * 3600000
  const bars = prices.flatMap((price, i) => {
    if (!price) return []
    const c = String(price), depth = ['10000000000000']
    return [{symbol: symbols[i], t, o:c, h:c, l:c, c, v:null, o_depth:depth, c_depth:depth}]
  })
  return {type:'batch', seq, t, bars, fills, account: {...account, positions}}
}
function replay(warmup_bars = 0) {
  const state = new BarsState({...hello, warmup_bars})
  const bot = strategy()
  return (...args) => {
    const b = batch(...args)
    state.applyBatch(b)
    return state.toOrders(bot.onBatch(state, b))
  }
}
const flat = Array(25).fill(100)
test('population z, rolling RSI and EMA trend veto', () => {
  assert.equal(indicators(flat.slice(1)), null)
  assert.equal(indicators(flat).rsi, 50)
  assert.equal(indicators(flat).z, 0)
  const low = indicators([...flat, 96])
  assert.ok(Math.abs(low.z + Math.sqrt(19)) < 1e-10)
  assert.equal(low.rsi, 0)
  assert.equal(dip(low), true)
  assert.equal(indicators([...flat, 101]).rsi, 100)
  assert.equal(indicators([...flat, 103, 102]).rsi, 75)
  assert.equal(dip(indicators(flat.map((p,i) => p-i))), false)
})

test('dip entries require a 25% cushion above round-trip costs', () => {
  const step = replay()
  for (let i=0;i<25;i++) step(i, [10000,10000])
  assert.deepEqual(step(25, [9940,9940]), [])
  // Both bounce. A has 40 bps left and B has 50, against a 42.5 bps threshold.
  const orders = step(26, [9955,9945])
  assert.deepEqual(orders.map(o => o.symbol), ['B'])
})

test('sizing obeys volatility, quote minimum, cash, weight and depth', () => {
  const state = new BarsState(hello)
  state.applyBatch(batch(0, [100]))
  const size = (vol, cash = state.cash) => budget(state, 'A', cash, vol, false)
  assert.equal(size(.005), 1700000000n)
  assert.equal(size(.024), 850000000n)
  assert.equal(size(.005, 999999n), 0n)
  assert.equal(size(.005, 1234567n), 1234567n)
  state.positions.set('A', {qty:24n, cost:2400000000n})
  assert.equal(size(.005), 100000000n)
  state.latest.get('A').c_depth = ['1000000000']
  assert.ok(size(.005) <= 2000000n)
})

test('warmup builds history, missing symbols stay out, only four slots', () => {
  const step = replay(40)
  for (let i=0;i<40;i++) assert.deepEqual(step(i, symbols.map(()=>i===39?95:100)), [])
  const orders = step(40, [0,96,96,96,96,96,96])
  assert.deepEqual(orders.map(o=>o.symbol), [...'BCDE'])
})

test('fallback waits for 36 scored batches and ranks fresh returns', () => {
  const step = replay(12)
  for (let i=0;i<48;i++) assert.deepEqual(step(i, [100,100,100,100]), [])
  const orders = step(48, [102,104,103,0])
  assert.deepEqual(orders.map(o=>o.symbol), ['B','C'])
  assert.equal(orders[0].notional_quote_units, '600000000')
})

test('stop uses cost, ignores missing bars, and cooldown starts on sale fill', () => {
  const step = replay()
  for (let i=0;i<25;i++) step(i, [i===24?97:100])
  const [buy] = step(25, [98])
  const positions = [{symbol:'A', qty:'10', cost_quote_units:'980000000'}]
  assert.deepEqual(step(26,[97],positions,[{...buy,status:'filled'}]), [])
  assert.deepEqual(step(27,[],positions), [])
  const [sell] = step(28,[93],positions)
  assert.equal(sell.qty,'10')
  assert.deepEqual(step(29,[97],[],[{...sell,status:'filled'}]), [])
  for (let i=30;i<33;i++) assert.deepEqual(step(i,[i===32?94:98]), [])
  assert.equal(step(33,[96])[0]?.side,'buy')
})

test('wait for a bounce and take profit at the mean', () => {
  const step = replay()
  for (let i=0;i<25;i++) step(i,[100])
  assert.deepEqual(step(25,[97]), [])
  const [buy] = step(26,[98])
  assert.equal(buy.side, 'buy')
  const positions = [{symbol:'A', qty:'10', cost_quote_units:'980000000'}]
  assert.equal(step(27,[100],positions,[{...buy,status:'filled'}])[0].side, 'sell')
})

test('72 rising bars yield eight fills without counting forced liquidation', () => {
  const step = replay()
  const open = new Map()
  let pending = [], count = 0
  for (let i=0;i<72;i++) {
    const fills = pending.map(o => ({...o, status:'filled'}))
    count += fills.length
    for (const {side,symbol} of fills) {
      if (side === 'buy') open.set(symbol,{symbol,qty:'5',cost_quote_units:'500000000'})
      else open.delete(symbol)
    }
    pending = step(i,symbols.map(()=>100+i),[...open.values()],fills)
  }
  assert.equal(count, 8)
  assert.equal(open.size, 0)
})
