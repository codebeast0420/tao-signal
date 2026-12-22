# Bittensor Proxy Trade Dashboard

Connect a proxy wallet, enter the wallet that granted proxy access, then buy or sell stake on-chain.

## What a trade does

1. Connect the proxy wallet from Talisman, Polkadot.js, or SubWallet.
2. Enter the proxied coldkey, subnet, amount, and slippage. The validator hotkey is filled from the subnet.
3. Click Buy or Sell, then sign in the wallet. The dashboard submits `proxy.proxy(...)` wrapping `addStakeLimit` or `removeStakeLimit`, and the trade fills only inside the slippage limit.
4. MEV Shield is on by default. The dashboard signs the proxy trade, encrypts it to the chain's rotating shield key, and submits `MevShield.submitEncrypted`. The wallet asks for two signatures.

Buy amount is TAO. Sell amount is alpha.

The dashboard submits the proxy trade directly. If the grant, balance, or stake is invalid, the error shown is the one returned by Bittensor. The proxy wallet needs a little TAO for the transaction fee.

## Run

```bash
npm install
npm run dev
```

Mainnet is Finney. Switch to testnet in the dashboard before sending a practice trade.
