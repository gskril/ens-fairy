/**
 * Dry-runs a full gift (approval, commit, register) against live
 * chain state with eth_simulateV1, to check that registrations work end to end.
 *
 *   bun run check            # mainnet
 *   bun run check sepolia    # sepolia
 *
 * Simulates from a made-up account that is given USDC for the dry run. Set
 * CHECK_ACCOUNT to use a real address and its actual balance instead. Uses the
 * FairyResolver from src/lib/contracts.ts when set; the registrar doesn't
 * check it, so any address works for the dry run.
 */
import { addEnsContracts } from '@ensdomains/ensjs'
import { randomSecret } from '@ensdomains/ensjs/utils'
import {
  type Address,
  createClient,
  encodeAbiParameters,
  http,
  keccak256,
  numberToHex,
  parseUnits,
  zeroAddress,
} from 'viem'
import { mainnet, sepolia } from 'viem/chains'

import { FAIRY_REFERRER, getFairyResolver } from '../src/lib/contracts'
import {
  dryRunGift,
  getErrorMessage,
  getPaymentTokenAddress,
} from '../src/lib/gift'

const isSepolia = process.argv[2] === 'sepolia'
const chain = addEnsContracts(isSepolia ? sepolia : mainnet)
const rpc =
  process.env.RPC_URL ??
  (isSepolia
    ? 'https://ethereum-sepolia-rpc.publicnode.com'
    : 'https://ethereum-rpc.publicnode.com')

const checkAccount = process.env.CHECK_ACCOUNT as Address | undefined
const account = checkAccount ?? '0x00000000000000000000000000000000000fa1e5'

// Storage slot of the balances mapping in each network's USDC contract
const usdcBalancesSlot = isSepolia ? 0n : 9n
const usdcBalance = {
  address: getPaymentTokenAddress(chain, 'usdc'),
  stateDiff: [
    {
      slot: keccak256(
        encodeAbiParameters(
          [{ type: 'address' }, { type: 'uint256' }],
          [account, usdcBalancesSlot]
        )
      ),
      value: numberToHex(parseUnits('1000', 6), { size: 32 }),
    },
  ],
}

const label = `ensfairycheck${Math.floor(Math.random() * 1e9)}`

const client = createClient({ chain, transport: http(rpc) })
const failure = await dryRunGift(
  client,
  {
    account,
    label,
    recipient: '0x000000000000000000000000000000000000fa1e',
    years: 1,
    token: 'usdc',
    secret: randomSecret(),
    resolverAddress: getFairyResolver(chain.id) ?? zeroAddress,
    referrer: FAIRY_REFERRER,
  },
  checkAccount ? undefined : [usdcBalance]
)

if (failure) {
  console.error(`✗ ${chain.name}: ${getErrorMessage(failure)}`)
  process.exit(1)
}

console.log(`✓ ${chain.name}: gifting ${label}.eth would succeed`)
