import { ethRegistrarNameRegisteredEventSnippet } from '@ensdomains/ensjs-abi/v2/ethRegistrar'
import {
  type Entry,
  type Snapshot,
  createReverseIndexer,
  shortMessage,
} from 'reverse-evm-indexer'
import {
  type Address,
  type Hex,
  type PublicClient,
  createPublicClient,
  http,
} from 'viem'

import { FAIRY_REFERRER } from './contracts'
import { getRegistrarAddress } from './gift'
import { type SupportedChainId, getChain } from './wagmi'

export { shortMessage }

// Registrations made through the site: the registrar's NameRegistered logs
// for our referrer, scanned newest first by reverse-evm-indexer.

/** Blocks from the start of 2026-10-27 UTC, before the referrer shipped (#20) */
const FLOORS: Record<SupportedChainId, bigint> = {
  1: 26_280_314n,
  11155111: 12_001_423n,
}

/** Bump when a Registration would come out differently: every visitor rescans */
const VERSION = 1

export interface Registration {
  label: string
  owner: Address
  resolver: Address
  paymentToken: Address
  base: string
  premium: string
  duration: string
  blockNumber: string
  logIndex: number
  transactionHash: Hex
  timestamp?: string
}

export interface ScanState {
  status: 'saved' | 'scanning' | 'done' | 'error'
  error?: string
  floor: bigint
  finalizedHead?: bigint
  scannedDownTo?: bigint
  registrations: Registration[]
}

type Registered = Omit<
  Registration,
  'blockNumber' | 'logIndex' | 'transactionHash' | 'timestamp'
>

function indexerFor(chainId: SupportedChainId) {
  return createReverseIndexer({
    id: `ens-fairy:registrations:${chainId}`,
    version: VERSION,
    address: getRegistrarAddress(getChain(chainId)),
    event: ethRegistrarNameRegisteredEventSnippet,
    args: { referrer: FAIRY_REFERRER },
    floor: FLOORS[chainId],
    timestamps: true,
    map: ({ args }): Registered | undefined => {
      if (!args.label || !args.owner) return undefined
      return {
        label: args.label,
        owner: args.owner,
        resolver: args.resolver!,
        paymentToken: args.paymentToken!,
        base: (args.base ?? 0n).toString(),
        premium: (args.premium ?? 0n).toString(),
        duration: (args.duration ?? 0n).toString(),
      }
    },
  })
}

const toRegistration = (e: Entry<Registered>): Registration => ({
  ...e.value,
  blockNumber: e.blockNumber.toString(),
  logIndex: e.logIndex,
  transactionHash: e.transactionHash,
  ...(e.timestamp !== undefined ? { timestamp: e.timestamp.toString() } : {}),
})

function toState(s: Snapshot<Registered>): ScanState {
  const status: ScanState['status'] =
    s.status === 'saved' || s.status === 'idle'
      ? 'saved'
      : s.status === 'error'
        ? 'error'
        : s.status === 'done' || s.status === 'aborted'
          ? 'done'
          : 'scanning'
  return {
    status,
    error: s.error,
    floor: s.floor,
    finalizedHead: s.finalizedHead,
    scannedDownTo: s.scannedDownTo,
    registrations: s.entries.map(toRegistration),
  }
}

/** The last scan of this network, or nothing if it has never been scanned */
export async function loadSavedScan(
  chainId: SupportedChainId
): Promise<ScanState | undefined> {
  try {
    localStorage.removeItem(`ens-fairy:registrations:${chainId}`)
    const saved = await indexerFor(chainId).read()
    return saved.status === 'idle' ? undefined : toState(saved)
  } catch {
    return undefined
  }
}

/** Waits for a scan in another tab; aborting `signal` deletes nothing */
export const clearCheckpoint = (
  chainId: SupportedChainId,
  signal: AbortSignal
) => indexerFor(chainId).reset({ signal })

/** A client for the RPC the visitor entered, checked to be on `chainId` */
export async function connectRpc(rpcUrl: string, chainId: SupportedChainId) {
  const chain = getChain(chainId)
  const client = createPublicClient({
    chain,
    transport: http(rpcUrl, { retryCount: 0 }),
  })
  const actual = await client.getChainId()
  if (actual !== chainId)
    throw new Error(`This RPC is for chain ${actual}, not ${chain.name}.`)
  return client as PublicClient
}

/** RPC failures resolve with status `error` */
export async function scanRegistrations({
  client,
  chainId,
  signal,
  onProgress,
}: {
  client: PublicClient
  chainId: SupportedChainId
  signal: AbortSignal
  onProgress: (state: ScanState) => void
}): Promise<ScanState> {
  const result = await indexerFor(chainId).run({
    client,
    signal,
    onProgress: (s) => onProgress(toState(s)),
  })
  return toState(result)
}
