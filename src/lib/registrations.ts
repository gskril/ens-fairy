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

/**
 * Registrations made through the site, found by scanning the registrar's
 * NameRegistered logs for our referrer (an indexed topic, so the RPC filters).
 *
 * The scan is gskril/reverse-evm-indexer: it walks backwards from the
 * finalized block so the newest registrations show up first, shrinks its chunk
 * to the RPC's range limit, and saves every chunk to IndexedDB so a later visit
 * only scans the blocks added since. Blocks above the finalized one are
 * re-fetched on every scan and never saved, so reorgs need no bookkeeping.
 */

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
  /** Unix seconds, absent if the block header couldn't be read */
  timestamp?: string
}

export interface ScanState {
  /** `saved` is a past scan read back from storage, before anything is fetched */
  status: 'saved' | 'scanning' | 'done' | 'error'
  error?: string
  floor: bigint
  finalizedHead?: bigint
  scannedDownTo?: bigint
  /** Newest first, including the unsaved tip window */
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

function toState(
  chainId: SupportedChainId,
  s: Snapshot<Registered>
): ScanState {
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
    floor: s.floor ?? FLOORS[chainId],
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
    // Scans used to be kept in localStorage: drop the old copy
    localStorage.removeItem(`ens-fairy:registrations:${chainId}`)
    const saved = await indexerFor(chainId).read()
    return saved.status === 'idle' ? undefined : toState(chainId, saved)
  } catch {
    return undefined
  }
}

/**
 * Deletes the saved scan. Waits for a scan running in another tab; aborting
 * `signal` gives up waiting, so a stopped rescan deletes nothing.
 */
export async function clearCheckpoint(
  chainId: SupportedChainId,
  signal?: AbortSignal
) {
  await indexerFor(chainId).reset(signal ? { signal } : {})
}

class ScanError extends Error {}

/** A client for the RPC the visitor entered, checked to be on `chainId` */
export async function connectRpc(rpcUrl: string, chainId: SupportedChainId) {
  const chain = getChain(chainId)
  const client = createPublicClient({
    chain,
    transport: http(rpcUrl, { retryCount: 0 }),
  })
  const actual = await client.getChainId()
  if (actual !== chainId)
    throw new ScanError(`This RPC is for chain ${actual}, not ${chain.name}.`)
  return client as PublicClient
}

/**
 * Scans, or follows a scan running in another tab. Resolves with the final
 * state; RPC failures come back as status `error`, not a rejection.
 */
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
    onProgress: (s) => onProgress(toState(chainId, s)),
  })
  return toState(chainId, result)
}
