export type Side = 'buy' | 'sell'

export type NetworkId = 'finney' | 'test'

export type WalletAccount = {
  address: string
  name?: string
  source: string
}

export type SignalStatus =
  | 'awaiting-signature'
  | 'submitted'
  | 'finalized'
  | 'failed'

export type Signal = {
  id: string
  proxyAddress: string
  proxiedAddress: string
  hotkey: string
  side: Side
  amount: number
  netuid: number
  slippage?: number
  mevShield?: boolean
  createdAt: string
  status: SignalStatus
  txHash?: string
  blockHash?: string
  error?: string
}

export type SubnetValidator = {
  uid: number
  hotkey: string
  stake: string
}
