import { ml_kem768 } from '@noble/post-quantum/ml-kem.js'
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js'
import type { ApiPromise } from '@polkadot/api'
import { xxhashAsU8a } from '@polkadot/util-crypto'

const MLKEM768_PUBLIC_KEY_LEN = 1184
const MAX_SHIELD_CIPHERTEXT = 32_768

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

export async function readShieldKey(chain: ApiPromise): Promise<{
  nextKey: Uint8Array
  expiresAt: number
  blockNumber: number
}> {
  const [header, keyCodec, expires] = await Promise.all([
    chain.rpc.chain.getHeader(),
    chain.query.mevShield.nextKey(),
    chain.query.mevShield.nextKeyExpiresAt(),
  ])
  const key = keyCodec as unknown as {
    isNone: boolean
    unwrap: () => ArrayLike<number>
  }

  if (key.isNone) {
    throw new Error('MEV Shield is unavailable: the next shield key is empty.')
  }

  const nextKey = Uint8Array.from(key.unwrap())
  if (nextKey.length !== MLKEM768_PUBLIC_KEY_LEN) {
    throw new Error(`MEV Shield key has unexpected length ${nextKey.length}.`)
  }

  return {
    nextKey,
    expiresAt: Number(expires.toString()),
    blockNumber: header.number.toNumber(),
  }
}

export function encryptShieldPayload(nextKey: Uint8Array, plaintext: Uint8Array): Uint8Array {
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(nextKey)
  const nonce = crypto.getRandomValues(new Uint8Array(24))
  const aead = xchacha20poly1305(sharedSecret, nonce).encrypt(plaintext)
  const keyHash = xxhashAsU8a(nextKey, 128)
  const kemLen = new Uint8Array(2)
  kemLen[0] = cipherText.length & 0xff
  kemLen[1] = (cipherText.length >> 8) & 0xff

  const ciphertext = concatBytes([keyHash, kemLen, cipherText, nonce, aead])
  if (ciphertext.length > MAX_SHIELD_CIPHERTEXT) {
    throw new Error('The MEV Shield payload is too large for the carrier.')
  }
  return ciphertext
}

export function assertShieldKeyFresh(blockNumber: number, expiresAt: number) {
  if (!expiresAt || blockNumber >= expiresAt) {
    throw new Error('The MEV Shield key expired before broadcast. Try the trade again.')
  }
}
