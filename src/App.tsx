import { useEffect, useMemo, useState, type FormEvent } from 'react'
import './App.css'
import {
  connectApi,
  executeTrade,
  getAlphaPriceRao,
  getFreeBalanceRao,
  limitPriceFromSlippage,
  pickHotkeyForTrade,
} from './chain'
import {
  loadNetwork,
  loadSessionAddress,
  loadSignals,
  saveNetwork,
  saveSessionAddress,
  saveSignals,
} from './storage'
import type {
  NetworkId,
  Side,
  Signal,
  SubnetValidator,
  WalletAccount,
} from './types'
import { formatUnits, parseUnits } from './units'
import {
  connectInjectedWallet,
  isSs58Address,
  listWalletSources,
  serverAccount,
  shortAddress,
} from './wallet'

function formatTime(value: string) {
  return new Date(value).toLocaleString()
}

function statusLabel(status: Signal['status']) {
  if (status === 'awaiting-signature') return 'Waiting for signature'
  if (status === 'submitted') return 'Submitted'
  if (status === 'finalized') return 'Finalized on chain'
  return 'Failed'
}

export default function App() {
  const [network, setNetwork] = useState<NetworkId>(loadNetwork)
  const [chainStatus, setChainStatus] = useState('Connecting to Bittensor…')
  const [proxyAddress, setProxyAddress] = useState<string | null>(loadSessionAddress)
  const [accounts, setAccounts] = useState<WalletAccount[]>([])
  const [showWalletModal, setShowWalletModal] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const [walletError, setWalletError] = useState('')

  // No wallet chosen yet: connect the server's key (the gateway key) by default.
  useEffect(() => {
    if (proxyAddress) return
    let live = true
    void serverAccount().then((server) => {
      if (live && server) {
        setProxyAddress(server.address)
        saveSessionAddress(server.address)
      }
    })
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const [proxiedAddress, setProxiedAddress] = useState('')
  const [hotkey, setHotkey] = useState('')
  const [validators, setValidators] = useState<SubnetValidator[]>([])
  const [hotkeyStatus, setHotkeyStatus] = useState('Enter a subnet ID to fill the validator hotkey.')
  const [netuid, setNetuid] = useState('1')
  const [amount, setAmount] = useState('')
  const [slippage, setSlippage] = useState('1')
  const [priceStatus, setPriceStatus] = useState('Enter a subnet ID to read the alpha price.')
  const [mevShield, setMevShield] = useState(true)
  const [side, setSide] = useState<Side>('buy')
  const [formError, setFormError] = useState('')
  const [formSuccess, setFormSuccess] = useState('')
  const [busy, setBusy] = useState(false)
  const [signals, setSignals] = useState<Signal[]>(loadSignals)

  const walletSources = useMemo(() => listWalletSources(), [])
  const [balanceRao, setBalanceRao] = useState<bigint | null>(null)

  // The proxy wallet's free TAO (it pays the fees), refreshed every 15 s and after each trade.
  useEffect(() => {
    setBalanceRao(null)
    if (!proxyAddress) return
    let live = true
    const load = () =>
      getFreeBalanceRao(network, proxyAddress)
        .then((value) => {
          if (live) setBalanceRao(value)
        })
        .catch(() => {})
    void load()
    const timer = window.setInterval(load, 15_000)
    return () => {
      live = false
      window.clearInterval(timer)
    }
  }, [network, proxyAddress, busy])
  const visibleSignals = signals.filter((signal) => signal.proxyAddress === proxyAddress)

  useEffect(() => {
    let cancelled = false
    connectApi(network)
      .then((api) => {
        if (!cancelled) {
          setChainStatus(
            `Connected · ${api.runtimeChain.toString()} · spec ${api.runtimeVersion.specVersion.toString()}`,
          )
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setChainStatus(error instanceof Error ? error.message : 'Could not connect to Bittensor.')
        }
      })
    return () => {
      cancelled = true
    }
  }, [network])

  useEffect(() => {
    const subnet = Number(netuid)
    let cancelled = false
    const timer = window.setTimeout(() => {
      if (!Number.isInteger(subnet) || subnet < 0) {
        setValidators([])
        setHotkey('')
        setHotkeyStatus('Enter a valid subnet ID to fill the validator hotkey.')
        return
      }
      setHotkeyStatus(`Loading validators for SN${subnet}…`)
      pickHotkeyForTrade({
        network,
        netuid: subnet,
        side,
        proxiedAddress,
      })
        .then((result) => {
          if (cancelled) return
          setValidators(result.validators)
          setHotkey(result.hotkey)
          const selected = result.validators.find((validator) => validator.hotkey === result.hotkey)
          if (result.heldRao !== undefined) {
            // Sell with a wallet entered: fill the amount with all the alpha it holds on this subnet.
            setAmount(result.heldRao > 0n ? formatUnits(result.heldRao) : '')
            setHotkeyStatus(
              result.heldRao > 0n
                ? `Wallet holds ${formatUnits(result.heldRao)} alpha on SN${subnet} with ${shortAddress(result.hotkey)}${
                    (result.heldOnHotkeys ?? 0) > 1 ? ` (largest of ${result.heldOnHotkeys} hotkeys)` : ''
                  } · amount auto-filled`
                : `Wallet holds no alpha on SN${subnet}.`,
            )
            return
          }
          setHotkeyStatus(
            selected
              ? `Auto-filled UID ${selected.uid} · ${selected.stake} alpha on SN${subnet}`
              : `Auto-filled validator for SN${subnet}`,
          )
        })
        .catch((error: unknown) => {
          if (cancelled) return
          setValidators([])
          setHotkey('')
          setHotkeyStatus(error instanceof Error ? error.message : 'Could not load subnet validators.')
        })
    }, 250)

    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [network, netuid, side, proxiedAddress])

  useEffect(() => {
    const subnet = Number(netuid)
    let cancelled = false
    const timer = window.setTimeout(() => {
      if (!Number.isInteger(subnet) || subnet < 0) {
        setPriceStatus('Enter a valid subnet ID to read the alpha price.')
        return
      }

      const slippagePercent = Number(slippage)
      if (!Number.isFinite(slippagePercent) || slippagePercent < 0 || slippagePercent >= 100) {
        setPriceStatus('Enter a slippage between 0 and 100.')
        return
      }

      setPriceStatus(`Reading SN${subnet} price…`)
      getAlphaPriceRao(network, subnet)
        .then((spotRao) => {
          if (cancelled) return
          const limitRao = limitPriceFromSlippage(spotRao, side, slippagePercent)
          setPriceStatus(
            `Spot ${formatUnits(spotRao)} TAO/alpha · ${
              side === 'buy' ? 'max' : 'min'
            } ${formatUnits(limitRao)} TAO/alpha at ${slippagePercent}% slippage`,
          )
        })
        .catch((error: unknown) => {
          if (cancelled) return
          setPriceStatus(error instanceof Error ? error.message : 'Could not read the alpha price.')
        })
    }, 250)

    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [network, netuid, side, slippage])

  function persistSignals(updater: Signal[] | ((current: Signal[]) => Signal[])) {
    setSignals((current) => {
      const next = typeof updater === 'function' ? updater(current) : updater
      saveSignals(next)
      return next
    })
  }

  function updateSignal(id: string, patch: Partial<Signal>) {
    persistSignals((current) =>
      current.map((signal) => (signal.id === id ? { ...signal, ...patch } : signal)),
    )
  }

  async function handleConnectClick() {
    setWalletError('')
    setConnecting(true)
    try {
      const found = await connectInjectedWallet()
      setAccounts(found)
      setShowWalletModal(true)
    } catch (error) {
      setWalletError(error instanceof Error ? error.message : 'Wallet connection failed.')
      setShowWalletModal(true)
    } finally {
      setConnecting(false)
    }
  }

  function selectAccount(address: string) {
    setProxyAddress(address)
    saveSessionAddress(address)
    setShowWalletModal(false)
    setWalletError('')
  }

  function disconnect() {
    setProxyAddress(null)
    saveSessionAddress(null)
    setFormSuccess('')
    setFormError('')
  }

  function changeNetwork(next: NetworkId) {
    setNetwork(next)
    saveNetwork(next)
    setChainStatus(`Connecting to ${next === 'finney' ? 'Finney mainnet' : 'testnet'}…`)
  }

  async function createSignal(event: FormEvent) {
    event.preventDefault()
    setFormError('')
    setFormSuccess('')

    if (!proxyAddress) {
      setFormError('Connect the proxy wallet first.')
      return
    }

    const target = proxiedAddress.trim()
    const validator = hotkey.trim()
    if (!isSs58Address(target)) {
      setFormError('Enter the SS58 address of the wallet that granted you proxy access.')
      return
    }
    if (target === proxyAddress) {
      setFormError('The proxied wallet must be different from the connected proxy wallet.')
      return
    }
    if (!isSs58Address(validator)) {
      setFormError('Enter the validator hotkey that will receive or release the stake.')
      return
    }

    const subnet = Number(netuid)
    if (!Number.isInteger(subnet) || subnet < 0) {
      setFormError('Enter a valid subnet ID.')
      return
    }

    let amountRao: bigint
    try {
      amountRao = parseUnits(amount)
    } catch (error) {
      setFormError(error instanceof Error ? error.message : 'Enter a valid amount.')
      return
    }
    if (amountRao <= 0n) {
      setFormError('Enter an amount greater than 0.')
      return
    }

    const slippagePercent = Number(slippage)
    if (!Number.isFinite(slippagePercent) || slippage.trim() === '' || slippagePercent < 0 || slippagePercent >= 100) {
      setFormError('Enter a slippage between 0 and 100.')
      return
    }

    setBusy(true)
    let signalId: string | null = null
    try {
      const signal: Signal = {
        id: crypto.randomUUID(),
        proxyAddress,
        proxiedAddress: target,
        hotkey: validator,
        side,
        amount: Number(amount),
        netuid: subnet,
        slippage: slippagePercent,
        mevShield,
        createdAt: new Date().toISOString(),
        status: 'awaiting-signature',
      }

      signalId = signal.id
      persistSignals((current) => [signal, ...current])

      const result = await executeTrade(
        network,
        {
          proxyAddress,
          proxiedAddress: target,
          hotkey: validator,
          side,
          amountRao,
          netuid: subnet,
          slippagePercent,
          mevShield,
        },
        (status) => {
          setFormSuccess(status)
          updateSignal(signal.id, { status: 'submitted' })
        },
      )
      updateSignal(signal.id, {
        status: 'finalized',
        txHash: result.txHash,
        blockHash: result.blockHash,
      })
      setAmount('')
      setFormSuccess(
        `${side.toUpperCase()} finalized for ${shortAddress(target)} · ${
          Number(amount)
        } ${side === 'buy' ? 'TAO' : 'alpha'} on SN${subnet} within ${slippagePercent}% slippage${
          mevShield ? ' with MEV Shield' : ''
        }.`,
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The proxy trade failed.'
      if (signalId) updateSignal(signalId, { status: 'failed', error: message })
      setFormError(message)
    } finally {
      setBusy(false)
    }
  }

  function removeSignal(id: string) {
    persistSignals((current) => current.filter((signal) => signal.id !== id))
  }

  return (
    <>
      <header className="topbar">
        <div className="brand">
          <small>Bittensor</small>
          <h1>Proxy Trade Dashboard</h1>
          <p className="chain-status">{chainStatus}</p>
        </div>
        <div className="topbar-actions">
          <label className="header-field">
            <span>Network</span>
            <select
              value={network}
              onChange={(event) => changeNetwork(event.target.value as NetworkId)}
              disabled={busy}
            >
              <option value="finney">Finney mainnet</option>
              <option value="test">Testnet</option>
            </select>
          </label>
          <div className="header-field">
            <span>Proxy wallet</span>
            {proxyAddress ? (
              <div className="wallet-row">
                <div className="wallet-chip" title={proxyAddress}>
                  {shortAddress(proxyAddress)}
                </div>
                <div className="wallet-chip wallet-balance" title="Free TAO of the proxy wallet (it pays the transaction fees)">
                  {balanceRao == null ? '… τ' : `${Number(formatUnits(balanceRao)).toLocaleString('en-US', { maximumFractionDigits: 4 })} τ`}
                </div>
                <button className="ghost-btn" type="button" onClick={disconnect}>
                  Disconnect
                </button>
                <button className="ghost-btn" type="button" onClick={() => window.location.assign('/logout')}>
                  Sign out
                </button>
              </div>
            ) : (
              <button className="primary-btn header-action" type="button" onClick={handleConnectClick} disabled={connecting}>
                {connecting ? 'Connecting…' : 'Connect Wallet'}
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="layout">
        <section className="card">
          <h2>Buy or sell with proxy</h2>
          <p className="hint">
            Connect the proxy wallet, enter the wallet that granted proxy access, then choose a
            subnet. The validator hotkey fills in automatically.
          </p>

          <form className="stack" onSubmit={createSignal}>
            <div className="session">
              <span>Connected proxy</span>
              <code>{proxyAddress ? shortAddress(proxyAddress) : 'Not connected'}</code>
            </div>

            <label>
              Proxied wallet address
              <input
                value={proxiedAddress}
                onChange={(event) => setProxiedAddress(event.target.value)}
                placeholder="5F3s... wallet that granted proxy access"
                autoComplete="off"
                spellCheck={false}
              />
            </label>

            <div className="row">
              <label>
                Subnet ID
                <input
                  value={netuid}
                  onChange={(event) => setNetuid(event.target.value)}
                  inputMode="numeric"
                  placeholder="1"
                />
              </label>
              <label>
                Amount ({side === 'buy' ? 'TAO' : 'alpha'})
                <input
                  value={amount}
                  onChange={(event) => setAmount(event.target.value)}
                  inputMode="decimal"
                  placeholder="0.00"
                />
              </label>
            </div>

            <label>
              Slippage (%)
              <input
                value={slippage}
                onChange={(event) => setSlippage(event.target.value)}
                inputMode="decimal"
                placeholder="1"
              />
              <div className="slippage-presets">
                {['0.5', '1', '2', '5'].map((preset) => (
                  <button
                    className={`preset-btn${slippage === preset ? ' active' : ''}`}
                    type="button"
                    key={preset}
                    onClick={() => setSlippage(preset)}
                  >
                    {preset}%
                  </button>
                ))}
              </div>
              <span className="meta">{priceStatus}</span>
            </label>

            <label>
              Validator hotkey
              <select
                value={hotkey}
                onChange={(event) => setHotkey(event.target.value)}
                disabled={validators.length === 0}
              >
                {validators.length === 0 ? (
                  <option value="">Waiting for subnet validators…</option>
                ) : (
                  validators.map((validator) => (
                    <option key={validator.hotkey} value={validator.hotkey}>
                      {validator.uid >= 0 ? `UID ${validator.uid}` : 'Held'} · {shortAddress(validator.hotkey)} · {validator.stake} alpha
                    </option>
                  ))
                )}
              </select>
              <span className="meta">{hotkeyStatus}</span>
            </label>

            <label className="shield-toggle">
              <input
                type="checkbox"
                checked={mevShield}
                onChange={(event) => setMevShield(event.target.checked)}
              />
              <span>
                MEV Shield
                <small>Encrypt the trade so the mempool cannot read it. The wallet signs twice.</small>
              </span>
            </label>

            <div className="sides">
              <button
                className={`side-btn buy${side === 'buy' ? ' active' : ''}`}
                type="button"
                onClick={() => setSide('buy')}
              >
                Buy
              </button>
              <button
                className={`side-btn sell${side === 'sell' ? ' active' : ''}`}
                type="button"
                onClick={() => setSide('sell')}
              >
                Sell
              </button>
            </div>

            {formError ? <p className="error">{formError}</p> : null}
            {formSuccess ? <p className="success">{formSuccess}</p> : null}

            <button className="primary-btn" type="submit" disabled={!proxyAddress || busy}>
              {busy ? 'Waiting for wallet…' : side === 'buy' ? 'Buy' : 'Sell'}
            </button>
          </form>
        </section>

        <section className="card">
          <h2>Trade history</h2>
          <p className="hint">Each trade is signed by the proxy wallet and sent to Bittensor.</p>

          {visibleSignals.length === 0 ? (
            <p className="empty" style={{ marginTop: 18 }}>
              No trades yet. Buy or sell to send a proxy trade.
            </p>
          ) : (
            <div className="signal-list">
              {visibleSignals.map((signal) => (
                <article className="signal-item" key={signal.id}>
                  <div className="signal-top">
                    <span className={`badge ${signal.side}`}>{signal.side}</span>
                    <strong>
                      {signal.amount} {signal.side === 'buy' ? 'TAO' : 'alpha'} · SN{signal.netuid}
                      {signal.slippage !== undefined ? ` · ${signal.slippage}% slip` : ''}
                      {signal.mevShield ? ' · MEV Shield' : ''}
                    </strong>
                  </div>
                  <div className="signal-meta">
                    <code>{shortAddress(signal.proxiedAddress)}</code>
                    <span className="meta">{formatTime(signal.createdAt)}</span>
                  </div>
                  <div className="signal-meta">
                    <span className="meta">Status: {statusLabel(signal.status)}</span>
                    <button className="ghost-btn" type="button" onClick={() => removeSignal(signal.id)}>
                      Remove
                    </button>
                  </div>
                  {signal.txHash ? (
                    <code className="hash">
                      {signal.txHash}
                    </code>
                  ) : null}
                  {signal.error ? <p className="error">{signal.error}</p> : null}
                </article>
              ))}
            </div>
          )}
        </section>
      </main>

      {showWalletModal ? (
        <div className="modal-backdrop" onClick={() => setShowWalletModal(false)}>
          <div className="modal" onClick={(event) => event.stopPropagation()}>
            <h2>Connect proxy wallet</h2>
            <p className="hint">
              {walletSources.length
                ? 'Choose the extension wallet that will sign proxy trades.'
                : 'A browser wallet extension is required to sign real trades.'}
            </p>

            {walletError ? <p className="error">{walletError}</p> : null}

            {accounts.length > 0 ? (
              <div className="account-list">
                {accounts.map((account) => (
                  <button
                    className="account-btn"
                    type="button"
                    key={`${account.source}-${account.address}`}
                    onClick={() => selectAccount(account.address)}
                  >
                    <code>{account.name || shortAddress(account.address)}</code>
                    <small>
                      {account.source} · {account.address}
                    </small>
                  </button>
                ))}
              </div>
            ) : null}

            <button className="ghost-btn" type="button" onClick={() => setShowWalletModal(false)}>
              Close
            </button>
          </div>
        </div>
      ) : null}

    </>
  )
}
