import type { NetworkId, Signal } from './types'

const SIGNALS_KEY = 'bittensor-proxy-signals'
const SESSION_KEY = 'bittensor-proxy-session'
const NETWORK_KEY = 'bittensor-proxy-network'

export function loadSignals(): Signal[] {
  try {
    const raw = localStorage.getItem(SIGNALS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as Signal[]
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export function saveSignals(signals: Signal[]) {
  localStorage.setItem(SIGNALS_KEY, JSON.stringify(signals))
}

export function loadSessionAddress(): string | null {
  return localStorage.getItem(SESSION_KEY)
}

export function saveSessionAddress(address: string | null) {
  if (address) localStorage.setItem(SESSION_KEY, address)
  else localStorage.removeItem(SESSION_KEY)
}

export function loadNetwork(): NetworkId {
  return localStorage.getItem(NETWORK_KEY) === 'test' ? 'test' : 'finney'
}

export function saveNetwork(network: NetworkId) {
  localStorage.setItem(NETWORK_KEY, network)
}
