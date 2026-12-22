import { web3Accounts, web3Enable, web3FromAddress } from '@polkadot/extension-dapp'
import type { Signer } from '@polkadot/api/types'
import { decodeAddress, encodeAddress } from '@polkadot/util-crypto'
import type { WalletAccount } from './types'

const DAPP_NAME = 'Bittensor Proxy Dashboard'
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{46,48}$/
const SS58_FORMAT = 42

export function isSs58Address(value: string): boolean {
  const address = value.trim()
  if (!BASE58.test(address)) return false
  try {
    decodeAddress(address)
    return true
  } catch {
    return BASE58.test(address)
  }
}

export function normalizeAddress(address: string): string {
  return encodeAddress(decodeAddress(address.trim()), SS58_FORMAT)
}

export function shortAddress(address: string): string {
  if (address.length <= 12) return address
  return `${address.slice(0, 6)}…${address.slice(-6)}`
}

// The server's own key (the gateway key): listed as a wallet account and signed for by the server, which
// signs only stake trades through proxy.proxy and the MEV Shield wrapper. Its secret never reaches the browser.
export const SERVER_SOURCE = 'server'
let serverKey: Promise<WalletAccount | null> | null = null

export function serverAccount(): Promise<WalletAccount | null> {
  serverKey ??= fetch('/api/key', { credentials: 'same-origin' })
    .then(async (response) => (response.ok ? ((await response.json()) as { address?: string; name?: string }) : null))
    .then((data) => (data?.address ? { address: data.address, name: data.name ?? 'Server key', source: SERVER_SOURCE } : null))
    .catch(() => null)
  return serverKey
}

async function isServerAddress(address: string): Promise<boolean> {
  const server = await serverAccount()
  if (!server) return false
  try {
    return normalizeAddress(server.address) === normalizeAddress(address)
  } catch {
    return server.address === address
  }
}

const serverSigner: Signer = {
  signPayload: async (payload) => {
    const response = await fetch('/api/sign', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload }),
    })
    const data = (await response.json().catch(() => ({}))) as { signature?: `0x${string}`; error?: string }
    if (!response.ok || !data.signature) throw new Error(data.error ?? `The server key could not sign (HTTP ${response.status}).`)
    return { id: 1, signature: data.signature }
  },
}

export function listWalletSources(): string[] {
  const injected = (window as Window & { injectedWeb3?: Record<string, unknown> }).injectedWeb3
  return injected ? Object.keys(injected) : []
}

export async function connectInjectedWallet(): Promise<WalletAccount[]> {
  const server = await serverAccount()
  if (server) {
    // The server key first; extension accounts after it when an extension is installed and shares any.
    let injected: WalletAccount[] = []
    try {
      injected = await connectExtensionAccounts()
    } catch {
      // no extension: the server key alone
    }
    return [server, ...injected.filter((account) => account.address !== server.address)]
  }
  return connectExtensionAccounts()
}

async function connectExtensionAccounts(): Promise<WalletAccount[]> {
  const extensions = await web3Enable(DAPP_NAME)
  if (extensions.length === 0) {
    throw new Error(
      'No wallet extension found. Install Talisman, Polkadot.js, or SubWallet, then refresh.',
    )
  }

  const accounts = await web3Accounts({ ss58Format: SS58_FORMAT })
  if (accounts.length === 0) {
    throw new Error('No wallet accounts were shared. Approve the wallet prompt and try again.')
  }

  return accounts.map((account) => ({
    address: account.address,
    name: account.meta.name,
    source: account.meta.source,
  }))
}

export async function getAccountSigner(address: string): Promise<Signer> {
  if (await isServerAddress(address)) return serverSigner
  await web3Enable(DAPP_NAME)
  const injector = await web3FromAddress(address)
  if (!injector.signer) {
    throw new Error('This wallet cannot sign transactions. Reconnect with a browser extension.')
  }
  return injector.signer
}

const QUANTUM_RESISTANT_TYPES = new Set(['mldsa65', 'falcon512', 'falcon1024'])

export function isQuantumResistant(type?: string | null): boolean {
  return typeof type === 'string' && QUANTUM_RESISTANT_TYPES.has(type)
}

export async function getInjectedAccount(address: string): Promise<{
  address: string
  type?: string
  accountMode?: string
} | null> {
  if (await isServerAddress(address)) return { address, type: 'sr25519' }
  const extensions = await web3Enable(DAPP_NAME)
  const target = normalizeAddress(address)

  for (const extension of extensions) {
    let accounts: Array<{ address: string; type?: string; accountMode?: string }>
    try {
      accounts = (await extension.accounts.get(true)) as Array<{
        address: string
        type?: string
        accountMode?: string
      }>
    } catch {
      accounts = (await extension.accounts.get()) as Array<{
        address: string
        type?: string
        accountMode?: string
      }>
    }
    const match = accounts.find((account) => {
      try {
        return normalizeAddress(account.address) === target
      } catch {
        return account.address === address
      }
    })
    if (match) return match
  }

  return null
}
