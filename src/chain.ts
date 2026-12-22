import { ApiPromise, SubmittableResult, WsProvider } from '@polkadot/api'
import type { Signer, SubmittableExtrinsic } from '@polkadot/api/types'
import type { ExtrinsicStatus, Hash } from '@polkadot/types/interfaces'
import { blake2AsHex, cryptoWaitReady } from '@polkadot/util-crypto'
import type { NetworkId, Side, SubnetValidator } from './types'
import { formatUnits } from './units'
import { assertShieldKeyFresh, encryptShieldPayload, readShieldKey } from './shield'
import {
  getAccountSigner,
  getInjectedAccount,
  isQuantumResistant,
  isSs58Address,
  normalizeAddress,
} from './wallet'

const SHIELD_ERA = 8

export const NETWORKS: Record<NetworkId, { label: string; endpoint: string }> = {
  finney: {
    label: 'Finney mainnet',
    endpoint: 'wss://entrypoint-finney.opentensor.ai:443',
  },
  test: {
    label: 'Testnet',
    endpoint: 'wss://test.finney.opentensor.ai:443',
  },
}

const SIGNED_EXTENSIONS = {
  ChargeTransactionPaymentWrapper: {
    extrinsic: { tip: 'Compact<Balance>' },
    payload: {},
  },
  SudoTransactionExtension: { extrinsic: {}, payload: {} },
  CheckShieldedTxValidity: { extrinsic: {}, payload: {} },
  SubtensorTransactionExtension: { extrinsic: {}, payload: {} },
  DrandPriority: { extrinsic: {}, payload: {} },
  CheckPqBinding: { extrinsic: {}, payload: {} },
}

let api: ApiPromise | null = null
let connectedNetwork: NetworkId | null = null

function asBigInt(value: unknown): bigint {
  if (typeof value === 'bigint') return value
  if (typeof value === 'number') return BigInt(value)
  if (typeof value === 'string') return BigInt(value)
  if (value && typeof value === 'object' && 'toString' in value) {
    return BigInt(String(value))
  }
  return 0n
}

export async function connectApi(network: NetworkId): Promise<ApiPromise> {
  await cryptoWaitReady()

  if (api && connectedNetwork === network && api.isConnected) {
    return api
  }

  if (api) {
    await api.disconnect()
    api = null
  }

  const provider = new WsProvider(NETWORKS[network].endpoint)
  api = await ApiPromise.create({ provider, signedExtensions: SIGNED_EXTENSIONS })
  connectedNetwork = network
  return api
}

export async function disconnectApi() {
  if (!api) return
  await api.disconnect()
  api = null
  connectedNetwork = null
}

export async function subnetExists(network: NetworkId, netuid: number): Promise<boolean> {
  const chain = await connectApi(network)
  const added = await chain.query.subtensorModule.networksAdded(netuid)
  return Boolean(added.toJSON())
}

export async function getSubnetValidators(
  network: NetworkId,
  netuid: number,
): Promise<SubnetValidator[]> {
  const chain = await connectApi(network)
  if (!(await subnetExists(network, netuid))) {
    throw new Error(`Subnet ${netuid} does not exist on this network.`)
  }

  const permits = (await chain.query.subtensorModule.validatorPermit(netuid)).toJSON() as
    | boolean[]
    | null
  const entries = await chain.query.subtensorModule.keys.entries(netuid)
  const validators: { uid: number; hotkey: string; stakeRao: bigint }[] = []

  await Promise.all(
    entries.map(async ([key, value]) => {
      const uid = Number(key.args[1]?.toString() ?? -1)
      if (uid < 0) return
      if (Array.isArray(permits) && permits.length > 0 && !permits[uid]) return

      const hotkey = normalizeAddress(value.toString())
      const stakeCodec = await chain.query.subtensorModule.totalHotkeyAlpha(hotkey, netuid)
      validators.push({
        uid,
        hotkey,
        stakeRao: asBigInt(stakeCodec.toString()),
      })
    }),
  )

  if (validators.length === 0) {
    throw new Error(`No validators found on subnet ${netuid}.`)
  }

  validators.sort((left, right) => (right.stakeRao > left.stakeRao ? 1 : right.stakeRao < left.stakeRao ? -1 : 0))
  return validators.map((validator) => ({
    uid: validator.uid,
    hotkey: validator.hotkey,
    stake: formatUnits(validator.stakeRao),
  }))
}

export async function getAlphaPriceRao(network: NetworkId, netuid: number): Promise<bigint> {
  const chain = await connectApi(network)
  if (!(await subnetExists(network, netuid))) {
    throw new Error(`Subnet ${netuid} does not exist on this network.`)
  }

  const price = await chain.call.swapRuntimeApi.currentAlphaPrice(netuid)
  const priceRao = asBigInt(price.toString())
  if (priceRao <= 0n) {
    throw new Error(`Could not read the alpha price for subnet ${netuid}.`)
  }
  return priceRao
}

export function limitPriceFromSlippage(spotRao: bigint, side: Side, slippagePercent: number): bigint {
  const scale = 1_000_000n
  const scaled = BigInt(Math.round(slippagePercent * 1_000_000))
  if (scaled < 0n || scaled >= 100n * scale) {
    throw new Error('Slippage must be between 0 and 100.')
  }

  if (side === 'buy') {
    return (spotRao * (100n * scale + scaled) + (100n * scale - 1n)) / (100n * scale)
  }

  const limit = (spotRao * (100n * scale - scaled)) / (100n * scale)
  if (limit <= 0n) {
    throw new Error('Slippage is too high for the current alpha price.')
  }
  return limit
}

/** Alpha the coldkey holds on a subnet, per hotkey, minus anything locked (e.g. long/short collateral); largest first. */
export async function getAlphaHoldings(
  network: NetworkId,
  coldkey: string,
  netuid: number,
): Promise<{ hotkey: string; availableRao: bigint }[]> {
  const chain = await connectApi(network)
  const rows = (await chain.call.stakeInfoRuntimeApi.getStakeInfoForColdkey(coldkey)).toJSON() as
    | { hotkey: string; netuid: number; stake: number | string; locked?: number | string }[]
    | null
  return (rows ?? [])
    .filter((row) => Number(row.netuid) === netuid)
    .map((row) => {
      const stake = asBigInt(String(row.stake ?? 0))
      const locked = asBigInt(String(row.locked ?? 0))
      return { hotkey: normalizeAddress(String(row.hotkey)), availableRao: stake > locked ? stake - locked : 0n }
    })
    .filter((row) => row.availableRao > 0n)
    .sort((left, right) => (right.availableRao > left.availableRao ? 1 : right.availableRao < left.availableRao ? -1 : 0))
}

export async function pickHotkeyForTrade(input: {
  network: NetworkId
  netuid: number
  side: Side
  proxiedAddress: string
}): Promise<{ hotkey: string; validators: SubnetValidator[]; heldRao?: bigint; heldOnHotkeys?: number }> {
  const validators = await getSubnetValidators(input.network, input.netuid)

  if (input.side === 'sell' && isSs58Address(input.proxiedAddress.trim())) {
    const holdings = await getAlphaHoldings(input.network, input.proxiedAddress.trim(), input.netuid)
    if (holdings.length > 0) {
      const top = holdings[0]
      // The wallet's alpha can sit on a hotkey that is not a permitted validator: keep it selectable.
      const list = validators.some((validator) => validator.hotkey === top.hotkey)
        ? validators
        : [{ uid: -1, hotkey: top.hotkey, stake: formatUnits(top.availableRao) }, ...validators]
      return { hotkey: top.hotkey, validators: list, heldRao: top.availableRao, heldOnHotkeys: holdings.length }
    }
    return { hotkey: validators[0].hotkey, validators, heldRao: 0n, heldOnHotkeys: 0 }
  }

  return { hotkey: validators[0].hotkey, validators }
}

function buildStakeCall(
  chain: ApiPromise,
  side: Side,
  hotkey: string,
  netuid: number,
  amountRao: bigint,
  limitPriceRao: bigint,
): SubmittableExtrinsic<'promise'> {
  if (side === 'buy') {
    return chain.tx.subtensorModule.addStakeLimit(
      hotkey,
      netuid,
      amountRao.toString(),
      limitPriceRao.toString(),
      false,
    )
  }
  return chain.tx.subtensorModule.removeStakeLimit(
    hotkey,
    netuid,
    amountRao.toString(),
    limitPriceRao.toString(),
    false,
  )
}

function decodeDispatchError(chain: ApiPromise, dispatchError: { isModule: boolean; asModule: unknown; toString: () => string }) {
  if (dispatchError.isModule) {
    try {
      const decoded = chain.registry.findMetaError(
        dispatchError.asModule as Parameters<ApiPromise['registry']['findMetaError']>[0],
      )
      const docs = decoded.docs.filter(Boolean).join(' ')
      return docs ? `${decoded.section}.${decoded.name}: ${docs}` : `${decoded.section}.${decoded.name}`
    } catch {
      return dispatchError.toString()
    }
  }
  return dispatchError.toString()
}

function chainErrorMessage(error: unknown): string {
  if (error && typeof error === 'object') {
    const rpc = error as { message?: unknown; data?: unknown; toString?: () => string }
    const message = typeof rpc.message === 'string' ? rpc.message : ''
    const data = typeof rpc.data === 'string' ? rpc.data : rpc.data ? String(rpc.data) : ''
    if (message && data && !message.includes(data)) return `${message}: ${data}`
    if (message) return message
    if (typeof rpc.toString === 'function') {
      const text = rpc.toString()
      if (text && text !== '[object Object]') return text
    }
  }
  return String(error)
}

function toHex(value: string | Uint8Array): `0x${string}` {
  if (typeof value === 'string') return value as `0x${string}`
  return `0x${Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('')}`
}

function hexToU8a(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex
  const out = new Uint8Array(clean.length / 2)
  for (let index = 0; index < out.length; index += 1) {
    out[index] = Number.parseInt(clean.slice(index * 2, index * 2 + 2), 16)
  }
  return out
}

function handleTradeResult(
  chain: ApiPromise,
  result: SubmittableResult,
  txHash: string,
  settled: { current: boolean },
  onStatus: (status: string) => void,
  resolve: (value: { txHash: string; blockHash: string }) => void,
  reject: (reason: Error) => void,
) {
  if (result.status.isReady) onStatus('Waiting for the wallet signature…')
  if (result.status.isBroadcast) onStatus('Transaction broadcast. Waiting for a block…')
  if (result.status.isInBlock) onStatus('Included in a block. Waiting for finalization…')

  if (
    !settled.current &&
    (result.status.isInvalid ||
      result.status.isDropped ||
      result.status.isUsurped ||
      result.status.isRetracted ||
      result.status.isFinalityTimeout)
  ) {
    settled.current = true
    reject(new Error(result.status.type))
    return
  }

  if (result.dispatchError && !settled.current) {
    settled.current = true
    reject(new Error(decodeDispatchError(chain, result.dispatchError)))
    return
  }

  if (result.status.isFinalized && !settled.current) {
    const failed = result.events.find(({ event }) => chain.events.system.ExtrinsicFailed.is(event))
    if (failed) {
      settled.current = true
      const [dispatchError] = failed.event.data
      reject(
        new Error(
          decodeDispatchError(
            chain,
            dispatchError as unknown as {
              isModule: boolean
              asModule: unknown
              toString: () => string
            },
          ),
        ),
      )
      return
    }

    settled.current = true
    resolve({
      txHash,
      blockHash: result.status.asFinalized.toHex(),
    })
  }
}

async function signQuantumTransaction(
  tx: SubmittableExtrinsic<'promise'>,
  address: string,
  walletSigner: Signer,
  options: { nonce?: number; era?: number } = {},
): Promise<{ signedTransaction: `0x${string}`; txHash: `0x${string}` }> {
  if (!walletSigner.signPayload) {
    throw new Error('This wallet cannot sign transactions. Reconnect with a browser extension.')
  }

  let signedTransaction: `0x${string}` | undefined
  const signer: Signer = {
    signPayload: async (payload) => {
      const result = await walletSigner.signPayload!({
        ...payload,
        withSignedTransaction: true,
      })
      if (result.signedTransaction) signedTransaction = toHex(result.signedTransaction)
      return result
    },
  }

  try {
    await tx.signAsync(address, {
      signer,
      withSignedTransaction: true,
      nonce: options.nonce,
      era: options.era,
    })
  } catch (error) {
    if (!signedTransaction) throw error
  }

  if (!signedTransaction) {
    throw new Error('The wallet did not return the signed transaction.')
  }

  return {
    signedTransaction,
    txHash: blake2AsHex(signedTransaction, 256) as `0x${string}`,
  }
}

function watchSignedTransaction(
  chain: ApiPromise,
  signedTransaction: `0x${string}`,
  txHash: `0x${string}`,
  onResult: (result: SubmittableResult) => void,
  onError: (error: unknown) => void,
): Promise<() => void> {
  const hash = chain.registry.createType('Hash', txHash) as Hash
  const toResult = async (status: ExtrinsicStatus): Promise<SubmittableResult> => {
    if (!status.isInBlock && !status.isFinalized) {
      return new SubmittableResult({ status, txHash: hash })
    }

    const blockHash = status.isInBlock ? status.asInBlock : status.asFinalized
    const { block, events } = await chain.derive.tx.events(blockHash)
    const txIndex = block.block.extrinsics.findIndex((extrinsic) => extrinsic.hash.toHex() === txHash)
    if (txIndex === -1) return new SubmittableResult({ status, txHash: hash })

    return new SubmittableResult({
      status,
      txHash: hash,
      txIndex,
      blockNumber: block.block.header.number.unwrap(),
      events: events.filter(
        ({ phase }) => phase.isApplyExtrinsic && phase.asApplyExtrinsic.eqn(txIndex),
      ),
    })
  }

  let queue = Promise.resolve()
  return chain.rpc.author.submitAndWatchExtrinsic(signedTransaction, (status) => {
    queue = queue
      .then(async () => onResult(await toResult(status)))
      .catch((error: unknown) => {
        onError(error)
      })
  }) as unknown as Promise<() => void>
}

async function signExtrinsicBytes(
  tx: SubmittableExtrinsic<'promise'>,
  address: string,
  walletSigner: Signer,
  quantum: boolean,
  nonce: number,
): Promise<Uint8Array> {
  if (quantum) {
    const signed = await signQuantumTransaction(tx, address, walletSigner, {
      nonce,
      era: SHIELD_ERA,
    })
    return hexToU8a(signed.signedTransaction)
  }

  await tx.signAsync(address, { signer: walletSigner, nonce, era: SHIELD_ERA })
  return new Uint8Array(tx.toU8a())
}

async function submitShieldedTrade(
  chain: ApiPromise,
  innerTx: SubmittableExtrinsic<'promise'>,
  address: string,
  walletSigner: Signer,
  quantum: boolean,
  onStatus: (status: string) => void,
): Promise<{ txHash: string; blockHash: string }> {
  const nonce = Number((await chain.rpc.system.accountNextIndex(address)).toString())
  onStatus('Sign the shielded trade (1 of 2)…')
  const innerBytes = await signExtrinsicBytes(innerTx, address, walletSigner, quantum, nonce + 1)
  const innerHash = blake2AsHex(innerBytes, 256)

  const shieldKey = await readShieldKey(chain)
  assertShieldKeyFresh(shieldKey.blockNumber, shieldKey.expiresAt)
  const ciphertext = encryptShieldPayload(shieldKey.nextKey, innerBytes)
  const outerTx = chain.tx.mevShield.submitEncrypted(toHex(ciphertext))

  onStatus('Sign the MEV Shield carrier (2 of 2)…')
  const outerBytes = await signExtrinsicBytes(outerTx, address, walletSigner, quantum, nonce)
  const outerHash = blake2AsHex(outerBytes, 256) as `0x${string}`

  const latest = await readShieldKey(chain)
  if (latest.nextKey.length !== shieldKey.nextKey.length || !latest.nextKey.every((byte, index) => byte === shieldKey.nextKey[index])) {
    throw new Error('The MEV Shield key rotated while signing. Try the trade again.')
  }
  assertShieldKeyFresh(latest.blockNumber, latest.expiresAt)

  onStatus('Broadcasting the MEV Shield carrier…')

  return new Promise((resolve, reject) => {
    const settled = { current: false }
    let unsubscribe: (() => void) | undefined

    const finish = (error?: Error, value?: { txHash: string; blockHash: string }) => {
      if (settled.current) return
      settled.current = true
      unsubscribe?.()
      if (error) reject(error)
      else if (value) resolve(value)
    }

    watchSignedTransaction(
      chain,
      toHex(outerBytes),
      outerHash,
      (result) => {
        if (settled.current) return

        if (result.status.isReady) onStatus('Waiting for the MEV Shield carrier…')
        if (result.status.isBroadcast) onStatus('MEV Shield carrier broadcast. Waiting for a block…')
        if (result.status.isInBlock) onStatus('Carrier included. Waiting for the shielded trade…')

        if (
          result.status.isInvalid ||
          result.status.isDropped ||
          result.status.isUsurped ||
          result.status.isRetracted ||
          result.status.isFinalityTimeout
        ) {
          finish(new Error(result.status.type))
          return
        }

        if (result.dispatchError) {
          finish(new Error(decodeDispatchError(chain, result.dispatchError)))
          return
        }

        if (!result.status.isInBlock && !result.status.isFinalized) return

        const blockHash = result.status.isInBlock ? result.status.asInBlock : result.status.asFinalized
        void chain.derive.tx
          .events(blockHash)
          .then(({ block, events }) => {
            if (settled.current) return
            const txIndex = block.block.extrinsics.findIndex((extrinsic) => extrinsic.hash.toHex() === innerHash)
            if (txIndex === -1) {
              if (result.status.isFinalized) {
                finish(new Error('The MEV Shield carrier landed, but the inner trade was not included.'))
              }
              return
            }

            const innerEvents = events.filter(
              ({ phase }) => phase.isApplyExtrinsic && phase.asApplyExtrinsic.eqn(txIndex),
            )
            const failed = innerEvents.find(({ event }) => chain.events.system.ExtrinsicFailed.is(event))
            if (failed) {
              const [dispatchError] = failed.event.data
              finish(
                new Error(
                  decodeDispatchError(
                    chain,
                    dispatchError as unknown as {
                      isModule: boolean
                      asModule: unknown
                      toString: () => string
                    },
                  ),
                ),
              )
              return
            }

            if (result.status.isFinalized || result.status.isInBlock) {
              onStatus('Shielded trade included. Waiting for finalization…')
            }
            if (result.status.isFinalized) {
              finish(undefined, {
                txHash: innerHash,
                blockHash: result.status.asFinalized.toHex(),
              })
            }
          })
          .catch((error: unknown) => {
            finish(new Error(chainErrorMessage(error)))
          })
      },
      (error) => finish(new Error(chainErrorMessage(error))),
    )
      .then((unsub) => {
        unsubscribe = unsub
        if (settled.current) unsubscribe()
      })
      .catch((error: unknown) => finish(new Error(chainErrorMessage(error))))
  })
}

/** Free (spendable) TAO of an account, in rao. */
export async function getFreeBalanceRao(network: NetworkId, address: string): Promise<bigint> {
  const chain = await connectApi(network)
  const account = (await chain.query.system.account(address)) as unknown as { data: { free: { toString(): string } } }
  return BigInt(account.data.free.toString())
}

export async function executeTrade(
  network: NetworkId,
  trade: {
    proxyAddress: string
    proxiedAddress: string
    hotkey: string
    side: Side
    amountRao: bigint
    netuid: number
    slippagePercent: number
    mevShield: boolean
  },
  onStatus: (status: string) => void,
): Promise<{ txHash: string; blockHash: string }> {
  const chain = await connectApi(network)
  const signer = await getAccountSigner(trade.proxyAddress)
  const account = await getInjectedAccount(trade.proxyAddress)
  const quantum = isQuantumResistant(account?.type)
  onStatus('Reading the subnet price…')
  const spotRao = await getAlphaPriceRao(network, trade.netuid)
  const limitPriceRao = limitPriceFromSlippage(spotRao, trade.side, trade.slippagePercent)
  const inner = buildStakeCall(
    chain,
    trade.side,
    trade.hotkey,
    trade.netuid,
    trade.amountRao,
    limitPriceRao,
  )
  const tx = chain.tx.proxy.proxy(trade.proxiedAddress, null, inner)

  if (trade.mevShield) {
    return submitShieldedTrade(chain, tx, trade.proxyAddress, signer, quantum, onStatus)
  }

  const submitQuantum = async () => {
    onStatus('Waiting for the wallet signature…')
    const { signedTransaction, txHash } = await signQuantumTransaction(tx, trade.proxyAddress, signer)
    onStatus('Transaction signed. Broadcasting to Bittensor…')

    return new Promise<{ txHash: string; blockHash: string }>((resolve, reject) => {
      const settled = { current: false }
      let unsubscribe: (() => void) | undefined

      watchSignedTransaction(
        chain,
        signedTransaction,
        txHash,
        (result) => {
          if (
            result.status.isFinalized &&
            result.events.length === 0 &&
            !result.dispatchError &&
            !settled.current
          ) {
            settled.current = true
            unsubscribe?.()
            reject(new Error('The signed transaction was finalized, but its events were not found.'))
            return
          }

          handleTradeResult(chain, result, txHash, settled, onStatus, resolve, reject)
          if (settled.current) unsubscribe?.()
        },
        (error) => {
          if (settled.current) return
          settled.current = true
          unsubscribe?.()
          reject(new Error(chainErrorMessage(error)))
        },
      )
        .then((unsub) => {
          unsubscribe = unsub
          if (settled.current) unsubscribe()
        })
        .catch((error: unknown) => {
          if (settled.current) return
          settled.current = true
          reject(new Error(chainErrorMessage(error)))
        })
    })
  }

  if (isQuantumResistant(account?.type)) {
    return submitQuantum()
  }

  try {
    return await new Promise<{ txHash: string; blockHash: string }>((resolve, reject) => {
      const settled = { current: false }

      tx.signAndSend(trade.proxyAddress, { signer }, (result) => {
        handleTradeResult(chain, result, tx.hash.toHex(), settled, onStatus, resolve, reject)
      }).catch((error: unknown) => {
        if (settled.current) return
        settled.current = true
        reject(new Error(chainErrorMessage(error)))
      })
    })
  } catch (error) {
    const message = chainErrorMessage(error)
    if (message.includes('withSignedTransaction')) {
      return submitQuantum()
    }
    throw error
  }
}
